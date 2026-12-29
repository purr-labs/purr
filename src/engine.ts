// The engine: everything purr holds for one host. Its accounts and identities, the host's client
// and connection, the poller, the sessions of the host's PRs and what is kept per PR, the merges,
// the outbox replay and the handlers of the host's own routes. One is made per host
// (`createEngine`), with what the process has once handed to it (`SharedServices`). It never sees
// another engine, nor the server it runs in.

import {
  CommentConflictError,
  DescriptionConflictError,
  type ReviewWriteAnswer,
  batchOfMark,
  eventBlockedReason,
  normalizeLineEndings,
  postSingleComment,
  prefetchedReviewWrite,
  preparedComment,
  refuseStaleComment,
  requireJoinableAtCommit,
  reviewWriteOfBatch,
  reviewedAnswer,
  reviewedBulkAnswer,
  sameLogin,
} from "./changeWrites.ts";
import type { ConversationOwner } from "./ai/conversations.ts";
import type { AboutChange } from "./ai/about.ts";
import type { AboutSource } from "./changeAbout.ts";
import { githubAiHandlers, type ChangeConversations } from "./changeConversations.ts";
import { type EarlyBody, admitRoute, readEarly } from "./changeRequests.ts";
import { IMMUTABLE_BYTES_CACHE } from "./repoReads.ts";
import {
  MIME,
  carriesBody,
  readBody,
  requestSignal,
  sendJson,
  sendUntrustedBytes,
  type RouteHandler,
} from "./http.ts";
import {
  carriedReceipt,
  sendCommittedOperation,
  sendStaleEpoch,
  settleOperation,
  type ChangeOperationRecords,
} from "./changeOperations.ts";
import { WIRE_STATES, checksAnswer, sessionPayloadOf, wireReview } from "./sessionPayload.ts";
import { asAssetUrlsBody, classifyAssetUrl } from "./assetUrls.ts";
import {
  asCommentDeleteBody,
  asCommentEditBody,
  asConversationBody,
  asDescriptionBody,
  asMarkBatchBody,
  asMarkBody,
  asReactionBody,
  asReviewBodyBody,
  asReviewCommentBody,
  asReviewedBody,
  asReviewedBulkBody,
  asSubmitBody,
  asThreadBody,
  asThreadReplyBody,
  asUndoBody,
} from "./writeBodies.ts";
import type { HostAnswers } from "./hostAnswers.ts";
import {
  REPO_CLONE_TAIL,
  STORED_CLONE_TAIL,
  REPOS_TAIL,
  USER_TAIL,
  cloneAction,
  type HostRouteKey,
} from "./hostRouteTable.ts";
import { untilAborted } from "./untilAborted.ts";
import { reconcileScopes, resetReconciles, resolveShallowScopes } from "./reconcileScopes.ts";
import { forgetOlderReviewPaging, resolveRequestScopes } from "./requestScopes.ts";
import { relationContext } from "./changeArtifacts.ts";
import { createHeadPrefetch } from "./headPrefetch.ts";
import { currentProcessReview, nextReviewRevision } from "./processStamps.ts";
import {
  GITHUB_PROVIDER,
  legacyKey,
  legacyKeyAsGivenOfSlug,
  legacyKeyOfSlug,
} from "./providers/github/prKeys.ts";
import { identityKey, userIdOfKey } from "./providers/github/identityKeys.ts";
import { NotOwnerError, publishOn, type Ledger } from "./ledger.ts";
import {
  OwnedElsewhereError,
  OwnerBudgetError,
  ReleaseFailedError,
  type PrOwners,
} from "./prOwners.ts";
import type { ChangeServices } from "./changeServices.ts";
import { noteIdRoute } from "./changeNotes.ts";
import {
  requireSnapshot,
  scopedRepoRead,
  type ArtifactRead,
  type ChangeHost,
  type ChangeRouted,
  type GitHubHandlers,
  type GitHubRequest,
  type GitHubServe,
  type RequestScopes,
  type RouteChange,
  type RouteSnapshot,
} from "./changeRoutes.ts";
import {
  isRecord,
  NotFound,
  requireKnownRev,
  requireRepoPath,
  requireString,
  scopeFor,
} from "./routeReads.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { assetEntry, canonicalWebOrigin, isPlainHttps, isValidLogin } from "@purr/github-refs";
import { camoEligibleHref, createCamoResolver, type CamoResolver } from "./camo.ts";
import * as git from "./git.ts";
import * as review from "./review.ts";
import { lineHistoryRoute } from "./lineHistoryRoute.ts";
import type { ProducerSession } from "./lineHistoryProducer.ts";
import { changeOperationsOf, type GitHubSession, type Session } from "./review.ts";
import * as marks from "./marks.ts";
import {
  applyCarryOver,
  reviewKey,
  serialized,
  undoReviewWrite,
  pushViewedForModeFlip,
  type ReviewWrite,
} from "./reviewWrites.ts";
import type { OperationRegistry } from "./operations.ts";
import { planCarryOver, strandedRevisions, type CarryOverEnv } from "./carryOver.ts";
import { computeChecksRollup } from "./checks.ts";
import { BadRequest } from "./scope.ts";
import { createGrace, LATE_RETRY_MS, type Grace, type ReadPart } from "./grace.ts";
import type { GitHub, PullRequestListItem, AddReviewThreadInput, PrTarget } from "./github.ts";
import {
  actingCandidates,
  createIdentityContexts,
  identityCensus,
  createSessionBindings,
  type IdentityContext,
  type IdentityContexts,
  type AccountReading,
  type BindingIncarnation,
  IdentityChangedError,
  IdentitySignedOutError,
  IdentityUnansweredError,
  keychainRefused,
  ReboundError,
  type RememberOutcome,
  type SessionIdentity,
  type SignedInSet,
  type TabNotice,
  UnknownIdentityError,
} from "./identityContexts.ts";
import {
  fileIdentityChoices,
  IDENTITY_CHOICES_FILE,
  type IdentityChoices,
} from "./identityChoices.ts";
import {
  fileIdentityReach,
  IDENTITY_REACH_FILE,
  withheldSsoOrgsOf,
  type IdentityReachStore,
} from "./reach.ts";
import { createReachController, type ReachController } from "./reachController.ts";
import type { JsonFileSystem } from "./jsonFileStore.ts";
import { createRouter } from "./routing.ts";
import {
  AccountChangedError,
  AuthAccountChangedError,
  SignedOutError,
  isSamePrincipal,
  keychainRefusalWarning,
  type Account,
  type IdentityStatus,
  type Lease,
  type Principal,
  type StoredIdentity,
} from "./account/account.ts";
import { createDeviceFlow, type DeviceFlowManager } from "./account/deviceFlow.ts";
import { CredentialLockBusyError } from "./account/credentialLock.ts";
import { ignoredTokenVariables } from "./account/ghSource.ts";
import { SecretStoreError } from "./account/secrets.ts";
import {
  AccountNotWritableError,
  AccountUnconfirmedError,
  createMutationAttempt,
  runWithMutationAttempt,
} from "./githubTransport.ts";
import {
  GitHubAbortError,
  GitHubApiError,
  GitHubNetworkError,
  isNotFoundOrInaccessible,
  isSamlForbidden,
  isUnauthorized,
  ssoAuthoriseUrl,
  ssoOrgFromError,
  ssoUrl,
} from "./githubErrors.ts";
import { isNetworkError, type Connectivity } from "./connectivity.ts";
import {
  classifyRemoteError,
  createCache,
  createDisposerScope,
  createWeakOwnerMemo,
  DisposedError,
  isAccountError,
  registerAccountScoped,
  type Classified,
  type DisposerScope,
} from "./cache.ts";
import type { BaseChangeDeps } from "./baseChange.ts";
import * as attachments from "./attachments.ts";
import * as outbox from "./outbox.ts";
import { createReviewPublisher } from "./reviewPublisher.ts";
import { createMentionableProvider } from "./mentions.ts";
import { loadWellKnownBots } from "./wellKnownBots.ts";
import { createUserProfileProvider } from "./userProfile.ts";
import { createAssetTokens } from "./assetTokens.ts";
import { BindingGoneError, guardScopedRead, type ScopedReadGuard } from "./scopedReadGuard.ts";
import {
  createMergeService,
  MERGE_ACK_TIMEOUT_MS,
  type MergeService,
  realDelay,
} from "./mergeService.ts";
import * as store from "./state.ts";
import { storageRoot } from "./hostStorage.ts";
import { cloneDirFor, clonePlaces, isManagedCloneDir, type CloneId } from "./cloneLayout.ts";
import type { ViewedChange, ViewedTarget } from "./viewedSync.ts";
import { getOrCreateAppDispatch, type MergeHold, type ReviewCaches } from "./appDispatch.ts";
import { composeReviewPayload, splitReviewPayload } from "./prLayers.ts";
import { type ScopeDeps, createScopeDeps } from "./scopeResolver.ts";
import {
  createOpenFn,
  createSessionManager,
  isKnownAttachmentRepo,
  isValidRepoSegment,
  LocalCopyGoneError,
  type BoundDeps,
  type PrRef,
  type SessionEntry,
  type ViewerRefreshOutcome,
  type SessionManager,
  protectedCacheDirs,
} from "./sessions.ts";
import { createPrSearcher, createRecentsProvider, type CwdOpenPrs } from "./search.ts";
import { HEAD_SCOPE } from "@purr/scope";
import {
  createPrBrowser,
  type PrBrowseOutcome,
  type PrBrowser,
  type PrBrowseRequest,
} from "./browse.ts";
import {
  BROWSE_FANOUT_GRACE_MS,
  actingPlaces,
  createMergedBrowser,
  encodeBrowseCursor,
  extractBrowseTarget,
  type MergedBrowseOutcome,
  pickAllBrowseIdentity,
} from "./browseMerged.ts";
import { createPrIdentityProvider, isIdentityStale } from "./prIdentity.ts";
import {
  launchIntent,
  launchTargetLabel,
  resolveLaunchTarget,
  type LaunchRequest,
} from "./launchTarget.ts";
import {
  actingWithKeys,
  authWithKeys,
  browseWithKeys,
  type AuthPayloadRead,
  type ByUserId,
  type PrActingRead,
  wireActivity,
  wireIdentities,
  githubWireRef,
  githubWireRefs,
} from "./providers/github/wireKeys.ts";
import { createPoller, defaultIntervalMs, type PrStatus, type QueueObservation } from "./poller.ts";
import type { ObservationHandle, Poller } from "./poller/types.ts";
import {
  createMergeOpStore,
  refOfPrKey,
  type MergeOpStoreOptions,
  type MergeStarter,
} from "./mergeOps.ts";
import { createMergeOpReconciler, type MergeOpReconciler } from "./mergeOpReconciler.ts";
import { effectiveHistoryPolicy, StorageDisabledError, type StorageJanitor } from "./storage.ts";
import type { Deepener } from "./deepen.ts";
import * as sessionCache from "./sessionCache.ts";
import type { SessionCacheDeps } from "./sessionCache.ts";
import { MoveService } from "./moveService.ts";
import { withWriteLease } from "./writeLease.ts";
import { EventBroker, type PurrEventPayloadMap } from "./events.ts";
import {
  annotationRollupFor,
  computeCompletedRunsFingerprint,
  createAnnotationsCache,
  hasPendingCheckRun,
  selectAnnotationEvidence,
  type AnnotationsCache,
} from "./annotations.ts";
import {
  changeKey,
  githubChangeId,
  githubChangeRef,
  type ChangeKey,
  type ChangeRef,
  wireRef,
  wireRefOrNull,
  type WireRef,
  type ChangeDescription,
  describePr,
  type GitHubChangeId,
  locatorOf,
} from "./providers/dispatch.ts";
import {
  providerCapabilities,
  requireCapability,
  type CapabilitySource,
} from "./providers/capabilities.ts";
import { narrowReviewPayload, narrowSavedReviewPayload } from "./providers/narrow.ts";
import { githubChangeOf, githubChangeOperations } from "./providers/github/operations.ts";
import {
  answeredError,
  EmptyReviewError,
  ReviewAlreadyPendingError,
  ReviewBodyRefusedError,
  type ChangeOperations,
  type CommentKind,
  type StackedChange,
} from "./providers/operations.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import { accountIdentities, type ReportedAccount } from "./usage.ts";
import {
  type ArtifactSearchPayload,
  type AttachmentPayload,
  type AttachmentRequest,
  type AuthPayload,
  type GhAccountsPayload,
  type PrStackRead,
  type IdentityPayload,
  type SignInPayload,
  type HostAuthPayload,
  type HostEntry,
  type LaunchOutcomePayload,
  type BrowseSource,
  type CheckAnnotationsPayload,
  type CheckStatusPayload,
  type CommitChecksPayload,
  type ConnectivityPayload,
  type DeleteBranchResultPayload,
  type DequeueResultPayload,
  type DeviceCodeResponsePayload,
  type DisableAutoMergeResultPayload,
  type EnableAutoMergeResultPayload,
  type RebaseStackResultPayload,
  type UpdateBranchResultPayload,
  type MarkBatchRequest,
  type MarkBatchResponse,
  type MentionablePayload,
  type MentionableUser,
  type MergeResultPayload,
  type PrChecksPayload,
  type PrStatusPayload,
  type ReviewPayload,
  type ReviewedBulkResult,
  type ReviewedResult,
  type UndoResult,
  type SessionPayload,
  type SubmitResult,
  type SyncStatusPayload,
  type UserProfilePayload,
  type DraftBody,
  type StateBody,
  type DescriptionPatchResult,
  type DescriptionPayload,
  type PrActingBody,
  type PrForgetRememberedBody,
  type ProviderCapabilities,
  type WriteReceipt,
  BINDING_INCARNATION_HEADER,
  type AssetUrlsPayload,
  SERVED_IDENTITY_HEADER,
  isHeaderSafeId,
  isIdentityTone,
  type IdentityTone,
  type AnswerStamp,
  DEGRADED_REMOTE_STATUSES,
  type RemoteSearchState,
} from "@purr/api-types";
import {
  answerFailure,
  DeepenDisabledError,
  type ErrorAccount,
  ListChangedError,
  OFFLINE_MESSAGE,
  OfflineError,
  OutboxConflictError,
  routeScopeOf,
} from "./errorAnswers.ts";

/**
 * GitHub's own attachment buckets. Exact names: S3 bucket names are global and
 * anyone can create `github-<anything>`, so a pattern would admit attacker buckets.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: github asset buckets set
const GITHUB_ASSET_BUCKETS: ReadonlySet<string> = new Set([
  "github-production-user-asset-6210df.s3.amazonaws.com",
  "github-production-repository-file-5c1aeb.s3.amazonaws.com",
  "github-cloud.s3.amazonaws.com",
]);

/** Where a proxied asset may redirect to. Never github.com itself, so no later hop is a token host. */
export const isAllowedAssetRedirect = (url: URL): boolean =>
  isPlainHttps(url) &&
  (url.hostname.endsWith(".githubusercontent.com") || GITHUB_ASSET_BUCKETS.has(url.hostname));

/** Redirects an asset read follows before giving up. */
const MAX_ASSET_REDIRECTS = 5;

/** Maximum allowed asset size (25 MiB) to avoid exhausting memory. */
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

/** Overall timeout (30 seconds) covering the asset fetch and body read. */
const ASSET_TIMEOUT_MS = 30_000;

type AssetFailure = { ok: false; status: number; error: string };

type AssetResult =
  | { ok: true; bytes: Buffer; contentType: string; filename: string }
  | AssetFailure;

/** The token for exactly this URL, or null: a lease's `authorize`, or none at all. */
type AuthorizeUrl = (url: string) => string | null;

const NO_TOKEN: AuthorizeUrl = () => null;

/**
 * A lease's `authorize` for the asset proxy, checked for currency at each
 * call (the walk calls it before every hop): once the account has moved on,
 * nothing more is dispatched (AGENTS.md section 6), not even anonymously; the
 * walk fails with `AccountChangedError`.
 */
export const currentLeaseAuthorizer =
  (account: Pick<Account, "isCurrent">, lease: Lease): AuthorizeUrl =>
  (target) => {
    if (!account.isCurrent(lease)) throw new AccountChangedError();
    return lease.authorize(target);
  };

/** Follows redirects by hand, re-checking each hop; the token goes only on the first. Returns the final response, or why the walk stopped. */
export const walkAssetRedirects = async (
  start: URL,
  authorize: AuthorizeUrl,
  signal: AbortSignal,
): Promise<Response | AssetFailure> => {
  let current = start;
  // Redirects are followed by hand so every hop is checked, and only the
  // first one (github.com/user-attachments) may carry the token. `authorize`
  // runs before every hop, with the exact string being fetched: a lease-backed
  // one throws once the lease is stale, so no hop of a stale walk dispatches.
  // Its answer is used on the first hop only and never held across hops:
  // whatever this loop becomes, a token only reaches a URL the lease itself
  // authorizes.
  for (let hop = 0; ; hop++) {
    const target = current.toString();
    const headers: Record<string, string> = { "User-Agent": "purr" };
    const token = authorize(target);
    if (hop === 0 && token) headers["Authorization"] = `Bearer ${token}`;
    const response = await fetch(target, {
      headers,
      redirect: "manual",
      signal,
    });
    const isRedirect = response.status >= 300 && response.status < 400;
    const location = isRedirect ? response.headers.get("location") : null;
    if (location === null) {
      if (isRedirect) {
        await response.body?.cancel();
        return {
          ok: false,
          status: response.status,
          error: `upstream returned ${String(response.status)}`,
        };
      }
      return response;
    }
    await response.body?.cancel();
    if (hop === MAX_ASSET_REDIRECTS) {
      return { ok: false, status: 502, error: "too many upstream redirects" };
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { ok: false, status: 502, error: "invalid upstream redirect" };
    }
    if (!isAllowedAssetRedirect(next)) {
      return { ok: false, status: 502, error: "disallowed upstream redirect" };
    }
    current = next;
  }
};

/** Fetches a proxied asset hop by hop: every redirect re-checked, the token only on the first hop, the body capped. Throws only when `signal` aborts. */
const fetchAsset = async (
  start: URL,
  authorize: AuthorizeUrl,
  signal: AbortSignal,
): Promise<AssetResult> => {
  const segments = start.pathname.split("/").filter(Boolean);
  const lastSegment = segments[segments.length - 1];
  let filename = "download";
  if (lastSegment) {
    try {
      filename = decodeURIComponent(lastSegment) || "download";
    } catch {
      filename = lastSegment;
    }
  }

  const walked = await walkAssetRedirects(start, authorize, signal);
  if (!(walked instanceof Response)) return walked;
  const upstream = walked;
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return {
      ok: false,
      status: upstream.status,
      error: `upstream returned ${String(upstream.status)}`,
    };
  }

  const contentLengthHeader = upstream.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_BYTES) {
      await upstream.body?.cancel();
      return { ok: false, status: 502, error: "upstream asset too large" };
    }
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (upstream.body) {
    const reader = upstream.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_ASSET_BYTES) {
            await reader.cancel();
            return { ok: false, status: 502, error: "upstream asset too large" };
          }
          chunks.push(value);
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
  }
  const bytes = Buffer.concat(chunks);
  const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
  return { ok: true, bytes, contentType, filename };
};

/**
 * Values of `PURR_NO_MERGE` that mean "no, merging is still allowed". Everything
 * else — including `true`, `yes`, `on` and any typo — disables it.
 *
 * The asymmetry is the point. A kill switch that recognised only the literal `"1"`
 * silently ALLOWED merging for `PURR_NO_MERGE=true`, which is the single most
 * likely way someone would write it. For a safeguard, "I could not parse your
 * intent" has to fail closed, not open: the cost of over-triggering is one person
 * merging on github.com instead, and the cost of under-triggering is exactly the
 * thing the switch exists to prevent.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: merge enabled values set
const MERGE_ENABLED_VALUES: ReadonlySet<string> = new Set(["0", "false", "no", "off"]);

/**
 * The merge kill switch (§3.9): `PURR_NO_MERGE` (or `--no-merge`) makes
 * `POST .../merge` answer 403 and the box render read-only, for people and orgs
 * whose policy is "merge only from GitHub". Read per request, not once at startup,
 * so a test (and a user with a wrapper script) can flip it without a restart —
 * which is also why `--no-merge` sets the env var rather than threading an option
 * through `startServer`.
 *
 * This is a USER-FACING safeguard, deliberately NOT the test guard: no test relies
 * on it to avoid merging — that is the default-deny fake `gh`'s job (§4.5), which
 * fails loudly on any unregistered mutation body.
 */
export const mergeDisabled = (): boolean => {
  const raw = process.env.PURR_NO_MERGE;
  if (raw === undefined) return false;
  // Whitespace-only counts as SET, not as an off-word. `PURR_NO_MERGE=" "` reads as an
  // attempt to set it (nobody types a space to mean "off"), and the empty string is
  // the same shape — `export PURR_NO_MERGE=` in a wrapper script is far more likely to
  // be a half-finished line than a deliberate opt-out. Fail closed on both, and keep
  // the explicit off-words as the one way back. Same asymmetry as `MERGE_ENABLED_VALUES`.
  return !MERGE_ENABLED_VALUES.has(raw.trim().toLowerCase());
};

export interface OutboxEntryIdsBody {
  entryIds: string[];
}

export const asEntryIdsBody = (body: unknown): OutboxEntryIdsBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (
    !Array.isArray(body.entryIds) ||
    !body.entryIds.every((id): id is string => typeof id === "string")
  ) {
    throw new BadRequest("expected entryIds array of strings");
  }
  return { entryIds: body.entryIds };
};

/** POST review/reviewers/request — re-request a review from one login. */
export interface ReviewerRequestBody {
  login: string;
}

export const asReviewerRequestBody = (body: unknown): ReviewerRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const login = requireString(body.login, "login");
  // Same format check `asLoginBody` (below) applies to the newer add/remove
  // routes — without it, a malformed login skipped straight to `gh`
  // (`github.requestReview`'s `user(login:)` lookup) instead of 400ing here.
  if (!isValidLogin(login)) throw new BadRequest("login must be a valid GitHub username");
  return { login };
};

/**
 * POST/DELETE review/reviewers and review/assignees — a login to add/remove,
 * format-validated against GitHub's own username charset (`isValidLogin`) so
 * a malformed login 400s here rather than surfacing as an opaque gh failure.
 * Validation runs before any offline check the route itself adds — the
 * standard 400-before-503 ordering (see the error mapping's own comment,
 * `answerFailure`): a bad login is wrong whether or not GitHub is
 * reachable, and reporting "you're offline" for it sends the user chasing
 * the wrong problem.
 */
export interface LoginBody {
  login: string;
}

export const asDraftBody = (body: unknown): DraftBody => {
  if (!isRecord(body) || typeof body.draft !== "boolean") {
    throw new BadRequest("expected boolean property 'draft'");
  }
  return { draft: body.draft };
};

export const asStateBody = (body: unknown): StateBody => {
  if (!isRecord(body) || (body.action !== "close" && body.action !== "reopen")) {
    throw new BadRequest('expected property \'action\': "close" or "reopen"');
  }
  return { action: body.action };
};

export const asLoginBody = (body: unknown): LoginBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const login = requireString(body.login, "login");
  if (!isValidLogin(login)) throw new BadRequest("login must be a valid GitHub username");
  return { login };
};

/**
 * Pending comments cannot exist without a pending review; when the payload
 * has none, any comment still marked pending is GitHub read-after-write lag
 * (observed live right after discarding a review). Dropping them keeps the
 * payload self-consistent. Exported for tests.
 */
export const dropStalePendingComments = (payload: ReviewPayload): ReviewPayload => {
  if (payload.pending) return payload;
  const threads = payload.threads
    .map((thread) => ({
      ...thread,
      comments: thread.comments.filter((comment) => !comment.pending),
    }))
    .filter((thread) => thread.comments.length > 0);
  return { ...payload, threads };
};

/**
 * `payload.pending: null` alongside still-pending-flagged comments is
 * ambiguous: it's either our own discard's read-after-write lag, or it's a
 * plain GET racing GitHub's `reviews(states:[PENDING])` propagation window
 * right after ANOTHER client (e.g. a second tab) created the pending review.
 * Only the former should strip comments — the latter would wipe genuinely
 * pending comments from that reader's view. `recordPendingDiscard` marks the
 * former; `dropStalePendingComments` only applies within
 * `PENDING_DISCARD_WINDOW_MS` of that mark.
 *
 * The mark is a non-consuming TTL, not consume-on-use: a concurrent GET
 * racing the DELETE handler's OWN refetch would otherwise consume the mark
 * first and let the discarder's own refetch pass lagging pending comments
 * through untouched. `dropStalePendingComments` already no-ops whenever
 * `payload.pending` is non-null, so the residual double-race a TTL leaves
 * (two reads inside the window, one seeing a since-recreated pending review)
 * is strictly narrower than the race consuming would reintroduce.
 */
export const PENDING_DISCARD_WINDOW_MS = 30_000;

/**
 * Records that WE just discarded the pending review for `key` (a PR's
 * `reviewKey`) in `discards`, the discarding identity's own. One entry per
 * PR — bounded in practice: an entry is pruned by `isRecentPendingDiscard` as
 * soon as it's read past the window, and any actively-reviewed PR is read
 * constantly.
 */
export const recordPendingDiscard = (
  key: ChangeKey,
  discards: Map<ChangeKey, number>,
  now: number = Date.now(),
): void => {
  discards.set(key, now);
};

/**
 * Whether `key` had a discard recorded within the last
 * `PENDING_DISCARD_WINDOW_MS`. Non-consuming (the mark stays until it
 * expires): a concurrent GET must not steal the evidence out from under
 * another read of the same PR — see the TTL-vs-consume note above. Prunes
 * the entry once expired. Exported for tests.
 */
export const isRecentPendingDiscard = (
  key: ChangeKey,
  discards: Map<ChangeKey, number>,
  now: number = Date.now(),
): boolean => {
  const at = discards.get(key);
  if (at === undefined) return false;
  if (now - at > PENDING_DISCARD_WINDOW_MS) {
    discards.delete(key);
    return false;
  }
  return true;
};

/**
 * Applies `dropStalePendingComments` only when `key`'s own recent discard is
 * still evidenced (see above); otherwise returns `payload` untouched, since
 * that's just GitHub's propagation lag rather than our discard's lag.
 * Exported for tests.
 */
export const reconcilePendingComments = (
  payload: ReviewPayload,
  key: ChangeKey,
  discards: Map<ChangeKey, number>,
  now: number = Date.now(),
): ReviewPayload =>
  isRecentPendingDiscard(key, discards, now) ? dropStalePendingComments(payload) : payload;

/**
 * The whole comment picture for a PR, fetched fresh from GitHub — pending
 * review, threads, and conversation in parallel. Cached in memory and on disk
 * so reopening purr or switching between routes does not block on repeated
 * network calls.
 *
 * `reconcile` attempts `reconcilePendingComments` and is only set on plain
 * reads and after an explicit discard; it only actually strips anything when
 * there's evidence of OUR OWN recent discard (see `recordPendingDiscard`) —
 * otherwise a `pending: null` payload passes through untouched, since
 * without that evidence it's indistinguishable from another client's
 * in-flight pending review still propagating. Mutation refetches pass
 * `reconcile: false`: right after a comment posts, `reviews(states:[PENDING])`
 * can lag behind `reviewThreads`, and dropping there would erase the
 * just-created comment from the response.
 */
const emptyReview = (): ReviewPayload => ({
  pending: null,
  threads: [],
  conversation: [],
  timeline: [],
});

export const outboxStoreFor = (sessionOrHost: GitHubSession | string): string =>
  storageRoot(
    "state",
    typeof sessionOrHost === "string" ? sessionOrHost : sessionOrHost.account.host().host,
  );

/** `session`'s change in the outbox: its file's address, and the entries that are its own. */
const outboxChangeOf = (session: GitHubSession): outbox.OutboxChange => ({
  repo: session.repo,
  number: session.pr.number,
  changeId: session.pr.id,
});

const outboxFor = (session: GitHubSession): outbox.Outbox | null =>
  outbox.outboxOf(outboxChangeOf(session), outboxStoreFor(session));

/** The PR's last adopted review, only when both its shared and viewer parts are stored. */
const storedReview = (
  session: GitHubSession,
  reviews?: ReviewCaches,
): ReviewPayload | undefined => {
  if (!reviews) return undefined;
  const [owner = "", repo = ""] = session.repo.split("/");
  const key = legacyKey({ owner, repo, number: session.pr.number });
  const shared = reviews.sharedReviews.peek(key)?.value;
  const viewer = reviews.viewerReviews.peek(key)?.value;
  return shared && viewer ? composeReviewPayload(shared, viewer) : undefined;
};

/**
 * The offline review payload: the last-known threads (or nothing) with the
 * PR's outbox merged in as `local` comments, flagged `offline` so the UI can
 * say so instead of presenting stale data as fresh. `signedIn` is the host's
 * set of signed-in owners (`IdentityContexts.signedIn`).
 */
export const offlineReviewPayload = (
  session: GitHubSession,
  signedIn: SignedInSet,
  capabilities: ProviderCapabilities,
  reviews?: ReviewCaches,
  adopted?: ReviewPayload,
): ReviewPayload => {
  const cached = narrowSavedReviewPayload(
    currentProcessReview(adopted ?? storedReview(session, reviews) ?? emptyReview()),
    capabilities,
  );
  const curState = session.account?.state();
  const currentPrincipal = curState?.kind === "signed-in" ? curState.principal : null;
  return {
    ...outbox.mergeOutbox(cached, outboxFor(session), currentPrincipal, signedIn),
    offline: true,
  };
};

const THREAD_COMMIT_OID = /^[0-9a-f]{40}$/;

/**
 * Merges every review thread's `originalCommit` into `session.reviewCommits` so
 * `since:<originalCommit>` ("Changes since <sha>") validates even when a
 * comment's commit was force-pushed off `session.pr.commits` and was not a
 * top-level `PullRequestReview.commit` (e.g. a commit-scoped comment, or a
 * thread older than the paged `reviews` window).
 */
const mergeThreadOriginalCommits = async (
  session: GitHubSession,
  threads: ReviewPayload["threads"],
): Promise<void> => {
  const seen = new Set<string>(session.reviewCommits ?? []);
  const discovered: string[] = [];
  for (const thread of threads) {
    const oid = thread.originalCommit;
    if (oid && THREAD_COMMIT_OID.test(oid) && !seen.has(oid)) {
      seen.add(oid);
      discovered.push(oid);
    }
  }
  if (discovered.length === 0) return;
  await publishOn(session, () => {
    const current = new Set<string>(session.reviewCommits ?? []);
    const next = [...(session.reviewCommits ?? [])];
    for (const oid of discovered) {
      if (!current.has(oid)) {
        current.add(oid);
        next.push(oid);
      }
    }
    session.reviewCommits = next;
  });
};

export const reviewPayload = async (
  session: GitHubSession,
  reconcile = false,
  deps: {
    github: GitHub;
    connectivity: Connectivity;
    reviews?: ReviewCaches;
    /** The reader's own recent discards (see `recordPendingDiscard`). */
    pendingDiscards: Map<ChangeKey, number>;
    mergeOutbox?: boolean;
    /** The host's signed-in owners (see `offlineReviewPayload`). */
    signedIn: SignedInSet;
    /** What the PR's provider supports. */
    capabilities: ProviderCapabilities;
  },
): Promise<ReviewPayload> => {
  const gh = deps.github;
  const conn = deps.connectivity;
  const reviews = deps.reviews;
  const discards = deps.pendingDiscards;
  // Known-offline: answer from the fallback immediately rather than spending
  // three gh timeouts per read — the poller (and any other gh call) is the
  // reconnect probe that flips this back.
  if (!conn.isOnline())
    return offlineReviewPayload(session, deps.signedIn, deps.capabilities, reviews);
  const accountRef = session.account ?? gh.account;
  const genAtStart = accountRef.generation();
  const change = changeOperationsOf(session, gh, deps.capabilities);
  let payload: ReviewPayload;
  let timelineError: string | undefined;
  try {
    const [pending, threads, conversation, timeline] = await Promise.all([
      change.pendingReview(),
      change.threads(),
      change.conversation(),
      // Known cost, deliberately left alone: this is a `--paginate` fetch on
      // EVERY review read, including the re-read after each comment post and
      // resolve. A TTL cache would cut the bursts, but the timeline's whole
      // job is to show the event a mutation just created, so the cache would
      // have to be invalidated by exactly those mutations — more invalidation
      // surface than the saved calls are worth at one PR's scale.
      //
      // The timeline is decorative: it enriches the Conversation view, and
      // nothing else in the payload depends on it. A GraphQL error, a null
      // page mid-pagination, or an itemType an older GHES doesn't know must
      // not take down pending comments and threads with it — degrade to an
      // empty timeline instead. Network failures still fall through to the
      // catch below (and so to the cached offline payload), since those mean
      // the whole read is untrustworthy, not just this part of it.
      change.timeline().catch((error: unknown) => {
        if (isNetworkError(error)) throw error;
        const raw = error instanceof Error ? error.message : String(error);
        timelineError = raw.trim() || "could not load timeline";
        return [];
      }),
    ]);
    payload = narrowReviewPayload(
      {
        pending,
        threads,
        conversation,
        timeline,
        ...(timelineError !== undefined ? { timelineError } : {}),
      },
      deps.capabilities,
    );
  } catch (error) {
    // The failed gh call has already reported itself (github.ts's seam), so
    // a network failure has flipped the tracker offline by now.
    if (isNetworkError(error))
      return offlineReviewPayload(session, deps.signedIn, deps.capabilities, reviews);
    throw error;
  }
  if (accountRef.generation() === genAtStart) {
    await mergeThreadOriginalCommits(session, payload.threads);
  }
  const reconciled = reconcile
    ? reconcilePendingComments(payload, reviewKey(session), discards)
    : payload;
  // Outbox entries still waiting (a replay in flight, or kept with a
  // syncError) stay visible as local comments even in a fresh online read.
  const curState = accountRef.state();
  const currentPrincipal = curState.kind === "signed-in" ? curState.principal : null;
  return deps.mergeOutbox === false
    ? reconciled
    : outbox.mergeOutbox(reconciled, outboxFor(session), currentPrincipal, deps.signedIn);
};

/**
 * PR-local mention candidates: the author plus every thread/conversation
 * comment's author and every submitted review's author — cheaply derived
 * from the same data the review payload already fetches, rather than a
 * separate gh round-trip. Never rejects (the `MentionableDeps.participants`
 * contract): a failed review fetch degrades to just the author.
 *
 * The timeline scan (`payload.timeline`, `type: "review"`) matters
 * specifically for bot reviewers like Copilot's PR-review bot: a
 * summary-only review with no inline comments never appears in `threads`,
 * so without this it wouldn't be offered as a mention candidate even though
 * it visibly participated in the PR.
 *
 * Each commenter's `kind`/`url` come from `authorIsBot`/`authorUrl` (or the
 * timeline's `actorIsBot`/`actorUrl`) — GraphQL's own `__typename` on that
 * specific comment/review's author, NEVER guessed from the login string.
 * That is what keeps a real human/org account whose login happens to match
 * a well-known bot (`claude`, `dependabot`, `codecov`, and
 * `copilot-pull-request-reviewer` all exist as distinct real accounts
 * today, verified live) from being mislabeled — see `dedupeMentionable`
 * (src/mentions.ts) for the other half: once this function has decided a
 * login's `kind`, the well-known-bots list is never allowed to override it.
 */
/**
 * One `MentionableUser` from a login plus its real GraphQL-derived (never
 * login-string-guessed) actor type. `kind`/`url` are omitted entirely (not
 * set to an explicit `undefined`) when not a bot — a spurious own key with
 * an `undefined` value would trip up a caller's strict-equality check
 * (tests, or any diff of two payloads) even though it means the same thing
 * as absent.
 */
const mentionableFrom = (
  login: string,
  isBot: boolean | undefined,
  url: string | undefined,
): MentionableUser => {
  const user: MentionableUser = { login };
  if (isBot) {
    user.kind = "bot";
    if (url !== undefined) user.url = url;
  }
  return user;
};

export const mentionParticipants = async (
  session: GitHubSession,
  fetchReviewPayload: (session: GitHubSession) => Promise<ReviewPayload>,
): Promise<Classified<MentionableUser[]>> => {
  // `is_bot`/`url` come from `gh pr view --json author` (normalized in
  // `github.ts#normalizeGhAuthor`) — the same real-actor-type source every
  // OTHER participant below reads, so a bot-authored PR (e.g. opened by
  // Dependabot) is badged/linked exactly like a bot commenter/reviewer is.
  // A deleted/ghost account (`session.pr.author` null — verified live:
  // `gh pr view --json author` returns `{"author":null}` for one) has no
  // login to mention at all, so the author list is simply empty for it —
  // same tolerance `prInfo`'s `author?.login` and `Header.tsx`'s
  // `pr.author ?? ""` already give a ghost author.
  const prAuthor = session.pr.author;
  const author: MentionableUser[] = prAuthor
    ? [mentionableFrom(prAuthor.login, prAuthor.isBot, prAuthor.url)]
    : [];
  try {
    const payload = await fetchReviewPayload(session);
    // Keyed by the EXACT (not lowercased) login GitHub returned, since a
    // login can legitimately recur across sources (a thread commenter who
    // also submitted a top-level review) — last write is fine, since the
    // same account's `isBot`/`url` never differ between two sightings.
    const commenters = new Map<string, MentionableUser>();
    const record = (
      login: string | undefined,
      isBot: boolean | undefined,
      url: string | undefined,
    ): void => {
      if (!login) return;
      commenters.set(login, mentionableFrom(login, isBot, url));
    };
    for (const thread of payload.threads) {
      for (const comment of thread.comments)
        record(comment.author, comment.authorIsBot, comment.authorUrl);
    }
    for (const comment of payload.conversation) {
      record(comment.author, comment.authorIsBot, comment.authorUrl);
    }
    for (const event of payload.timeline) {
      if (event.type === "review") record(event.actor, event.actorIsBot, event.actorUrl);
    }
    if (prAuthor) commenters.delete(prAuthor.login);
    return { kind: "ok", value: [...author, ...commenters.values()] };
  } catch (error) {
    if (error instanceof SignedOutError || error instanceof AccountChangedError) {
      return { kind: "account", value: author };
    }
    return { kind: "failure", value: author };
  }
};

/**
 * A scoped read's bytes (a minted asset, a raw file): never stored, so every reuse asks again and
 * its binding is checked again. Nothing here can tell whether the bytes behind a mutable asset
 * URL changed, so no validator stands in for that.
 */
const SCOPED_BYTES_CACHE = "private, no-store";
/**
 * The login a profile route names, from its encoded path segment. Malformed percent-encoding
 * (e.g. `%zz`) throws a URIError, not a validation failure purr defines: mapped to the same 400
 * an invalid-charset login gets, rather than an uncaught 500.
 */
const loginOfSegment = (segment: string): string => {
  let login: string;
  try {
    login = decodeURIComponent(segment);
  } catch {
    throw new BadRequest("login must be a valid GitHub username");
  }
  if (!isValidLogin(login)) throw new BadRequest("login must be a valid GitHub username");
  return login;
};

/** A profile route's answer: the profile, or a 404 naming the login. */
const profileAnswer = (
  login: string,
  profile: UserProfilePayload | null,
): { status: number; body: UserProfilePayload | { error: string } } =>
  profile === null
    ? { status: 404, body: { error: `no such user: ${login}` } }
    : { status: 200, body: profile };

export interface EngineOptions {
  /**
   * Wires up the background history download: the routes of a clone
   * (`hostRouteTable.ts`), and (from the next layer) the shallow
   * fast path itself. `undefined` — the default, and what every test that
   * doesn't ask for one gets — means the clone routes 503
   * `deepen_disabled`, `createOpenFn` keeps using `gh repo clone --bare`, and
   * `fetchPullRequest` keeps taking its full-clone branch on the complete
   * clones the route-test fleet builds. So the fleet is behaviourally
   * unchanged without one. `src/launch.ts#launchWeb` has one made for every
   * engine (`SharedServices.deepenerFor`).
   */
  deepen?: Deepener;
  /**
   * The url written into a NEW cache clone's `remote.origin.url` under the
   * shallow path. Defaults to `https://<host>/<owner>/<repo>.git`; route tests
   * point it at a filesystem remote so the whole fast path runs with no
   * network and no `gh` in any fetch. Ignored entirely under `eager`, which
   * clones through gh exactly as before.
   */
  cloneRemoteUrl?: (repo: string) => string;
  /**
   * Whether to use the on-disk session cache for instant startup without
   * network blocking. Defaults to true.
   */
  sessionCache?: boolean;
  /**
   * Cache for CI check run annotations, valid per head while completed checks are unchanged.
   * Defaults to a fresh AnnotationsCache instance of the engine's own, cleared as it closes.
   */
  annotationsCache?: AnnotationsCache;
  /**
   * The clock the stacked-PR async merge poll loop (`POST .../merge`, §5.4)
   * waits on between `asyncMergeResult` calls. Defaults to a real
   * `setTimeout`-backed sleep; tests inject one that resolves immediately so
   * the 1s-interval/90s-budget loop doesn't actually take 90 seconds.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The clock the SAME poll loop reads its deadline from. Defaults to
   * `Date.now`. The budget is wall-clock time, not "number of sleeps": each
   * poll also spawns a `gh api` child process, whose own latency (a slow
   * network, a loaded machine) must count against the 90s too — otherwise a
   * slow-but-real poll cycle could hold `mergeService`'s in-flight merge guard
   * for well over 90s while `sleep` alone stayed inside budget. Tests inject
   * a fake `now` alongside `sleep` so the budget-exhaustion path is exercised
   * without a real 90-second wait.
   */
  now?: () => number;
  /** Test hook for the merge-operation store (async-merge spec §3.6). */
  mergeOpStoreOptions?: MergeOpStoreOptions;
  /**
   * Test hook: how long a merge waits on its follow-up status refresh before
   * answering without it (the poller catches up on its next tick).
   */
  mergeAckTimeoutMs?: number;
  /** Test hook: how long a proxied asset's fetch and body read may take in all. */
  assetTimeoutMs?: number;
  /** Custom session opener; defaults to defaultOpen. Used by route tests. */
  openFn?: (
    ref: PrRef,
    ledger: Ledger,
    previous?: GitHubSession,
  ) => GitHubSession | Promise<GitHubSession>;
  /** Injected GitHub client */
  github: GitHub;
  /** Injected connectivity tracker */
  connectivity: Connectivity;
  /** Injected GitHub account */
  account?: Account;
  /**
   * Identity contexts whose default is `account`; omitted, the engine builds them with no
   * pinned factory (only the default identity).
   */
  identities?: IdentityContexts;
  /** Injected device flow manager */
  deviceFlow?: DeviceFlowManager;
  /**
   * The host's remembered identity choices; defaults to `fileIdentityChoices` at
   * `IDENTITY_CHOICES_FILE` in the host's state directory. Every read and write of them goes
   * through this factory, opened lazily once when routing or an acting answer with choices
   * first runs (spec §12: never with one identity). Tests pass a spy.
   */
  identityChoices?: () => IdentityChoices;
  /**
   * The host's persisted per-identity reach and past repo involvement; defaults to
   * `fileIdentityReach` at `IDENTITY_REACH_FILE` in the host's state directory. Opened lazily
   * once, only while two or more stored identities can act (spec §12: never with one).
   * Routing, acting and auth answers, and the reach refresh controller all read this one store.
   * Tests pass a spy.
   */
  identityReach?: () => IdentityReachStore;
  /**
   * Whether the reach refresh controller runs (live contexts' first-load, daily and surprise
   * refreshes, and "Check again"); it does nothing while fewer than two identities can act.
   * Defaults to `true`; `startPrServer` passes `false` unless a test opts in.
   */
  reachRefresh?: boolean;
  /**
   * Test hook: the file system the default `fileIdentityChoices` and `fileIdentityReach` stores
   * use. The single-identity guards (`test/routingSingleIdentity.test.ts`,
   * `test/reachSingleIdentity.test.ts`) watch file access through it, so every store the engine
   * builds must take it; one that reads the file through `node:fs` directly would go unseen.
   */
  jsonFs?: JsonFileSystem;
  /**
   * Test hook: where the engine looks its host's column up. Defaults to the providers' own
   * columns (`providerCapabilities`); only tests pass another source.
   */
  capabilities?: CapabilitySource;
}

/** The account an engine made with `options` serves by default. */
export const engineAccount = ({
  account,
  github,
}: Pick<EngineOptions, "account" | "github">): Account => account ?? github.account;

/** The host an engine made with `options` serves, known before it is made and asked of nobody. */
export const engineHost = (options: Pick<EngineOptions, "account" | "github">): string =>
  engineAccount(options).host().host;

/**
 * What one change request's admission leaves for the rest of the request: the identity it
 * resolved, its scoped read's guard and its write's operation and ledger admission, which its
 * error answer and its end read.
 */
interface ChangeRequestState {
  servedCtx: IdentityContext | undefined;
  /** The served account's generation when it was resolved: reach is recorded only in it. */
  servedGeneration: number;
  /** A scoped read's answer, held to its binding incarnation (`guardScopedRead`). */
  scopedGuard: ScopedReadGuard | null;
  writeOpContext: { ledger: Ledger; ops: OperationRegistry; id: string } | null;
  endWriteAdmit: (() => void) | undefined;
  readonly stamp: (account: Account) => void;
  readonly answerAsset: (target: URL, as: Account, cacheControl: string) => Promise<void>;
}

/** GitHub's PR `ref`, served from `entry` by `host`, as a change route reads it. */
const githubRouteChange = (entry: SessionEntry, ref: PrRef, host: ChangeHost): RouteChange => ({
  id: githubChangeRef(entry.session.account.host().host, ref),
  display: { owner: ref.owner, repo: ref.repo },
  session: entry.session,
  commitViews: (mode) => entry.commitViews(mode),
  write: async (run) => await serialized(entry.session, async () => await run()),
  host,
});

/** `PUT …/acting`'s body: the identity the tab chose, and how far to remember it. */
const asActingBody = (body: unknown, host: string): ByUserId<PrActingBody> => {
  if (!isRecord(body)) throw new BadRequest("expected { identityKey, remember? }");
  const userId = userIdOfBodyKey(body.identityKey, host);
  const { remember } = body;
  if (remember === undefined) return { userId };
  if (remember !== "repo" && remember !== "owner") {
    throw new BadRequest('remember must be "repo" or "owner"');
  }
  return { userId, remember };
};

/** `DELETE …/acting/remembered`'s body: the remembered choice the tab shows. */
const asForgetRememberedBody = (body: unknown, host: string): ByUserId<PrForgetRememberedBody> => {
  if (!isRecord(body)) throw new BadRequest("expected { scope, identityKey }");
  const userId = userIdOfBodyKey(body.identityKey, host);
  const { scope } = body;
  if (scope !== "repo" && scope !== "owner") {
    throw new BadRequest('scope must be "repo" or "owner"');
  }
  return { scope, userId };
};

/** `{ ghAccount?: string }`; an absent body is `{}`. */
const asGhBody = (body: unknown): { ghAccount?: string } => {
  if (body === undefined || body === null) return {};
  if (!isRecord(body) || (body.ghAccount !== undefined && typeof body.ghAccount !== "string")) {
    throw new BadRequest("expected { ghAccount?: string }", "invalid-body");
  }
  return body.ghAccount === undefined ? {} : { ghAccount: body.ghAccount };
};

/**
 * The user id a body's identity key names on `host` (`userIdOfKey`), or a 400: the wire names an
 * identity only by its key, and the engine keeps it by user id.
 */
const userIdOfBodyKey = (value: unknown, host: string): string => {
  if (typeof value !== "string" || value === "") {
    throw new BadRequest("expected { identityKey: string }", "invalid-body");
  }
  const named = userIdOfKey(value, host);
  if ("refused" in named) throw new BadRequest(`identityKey: ${named.refused}`, "invalid-body");
  return named.userId;
};

/** An auth route's body `{ identityKey }`, as the user id it names on `host`. */
const asUserIdBody = (body: unknown, host: string): { userId: string } => {
  if (!isRecord(body)) throw new BadRequest("expected { identityKey: string }", "invalid-body");
  return { userId: userIdOfBodyKey(body.identityKey, host) };
};

const asIdentityProfileBody = (
  body: unknown,
  host: string,
): { userId: string; label?: string | null; color?: IdentityTone } => {
  const { userId } = asUserIdBody(body, host);
  if (!isRecord(body)) {
    throw new BadRequest("expected { identityKey, label?, color? }", "invalid-body");
  }
  const out: { userId: string; label?: string | null; color?: IdentityTone } = { userId };
  if ("label" in body && body.label !== undefined) {
    if (body.label !== null && typeof body.label !== "string") {
      throw new BadRequest("label must be a string or null", "invalid-body");
    }
    out.label = body.label;
  }
  if ("color" in body && body.color !== undefined) {
    if (!isIdentityTone(body.color)) {
      throw new BadRequest("color must be a valid identity tone", "invalid-body");
    }
    out.color = body.color;
  }
  return out;
};

const asTokenBody = (body: unknown): { token: string } => {
  if (!isRecord(body) || typeof body.token !== "string") {
    throw new BadRequest("expected { token: string }", "invalid-body");
  }
  return { token: body.token };
};

/**
 * Validates a `POST …/attachments` body of a PR: the file alone, its repo being the PR's (the
 * path's segments are validated with every PR path's rules, since the repo reaches gh argv).
 * Exported for direct unit-testing.
 */
export const asAttachmentFileBody = (body: unknown): AttachmentRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    name: requireString(body.name, "name"),
    contentType: requireString(body.contentType, "contentType"),
    data: requireString(body.data, "data"),
  };
};

/**
 * Whether `repo` is one purr is actually reviewing — an open session's repo, or
 * a saved one's. GitHub's user-attachment upload only needs SOME repo the viewer
 * can write to, so without this check the loopback API would happily mint an
 * attachment against any such repo, which is wider than the client ever needs
 * (it always sends the open PR's own repo). Not a boundary — the API is
 * loopback-only and same-origin-guarded — just least privilege.
 */

/**
 * The GitHub half of the recents: the cwd repo's resolved name plus its
 * open PRs, scoped by gh's base-repo resolution (upstream over origin) so fork
 * clones list the base repo's PRs. Cached for 5 minutes by
 * `createRecentsProvider`, which merges it on every call with fresh local
 * sessions (`store.listSessions`).
 */
const recentPrs = async (
  gh: GitHub,
  capabilities: ProviderCapabilities,
): Promise<Classified<CwdOpenPrs>> => {
  const curState = gh.account.state();
  if (curState.kind !== "signed-in") {
    return {
      kind: "account",
      value: { cwdRepo: null, openPrs: [] },
    };
  }
  let cwdRepo: string | null = null;
  let degraded = false;
  try {
    cwdRepo = await gh.currentRepo();
  } catch (err) {
    if (
      err instanceof SignedOutError ||
      err instanceof AccountChangedError ||
      err instanceof AccountNotWritableError
    ) {
      return {
        kind: "account",
        value: { cwdRepo: null, openPrs: [] },
      };
    }
    if (err instanceof Error && err.message === "unable to determine current repository") {
      cwdRepo = null;
    } else {
      degraded = true;
    }
  }

  let openPrs: PullRequestListItem[] = [];
  if (cwdRepo) {
    try {
      openPrs = await gh.listPullRequests(capabilities);
    } catch (error) {
      if (
        error instanceof SignedOutError ||
        error instanceof AccountChangedError ||
        error instanceof AccountNotWritableError
      ) {
        return {
          kind: "account",
          value: { cwdRepo, openPrs: [] },
        };
      }
      degraded = true;
    }
  }
  return degraded
    ? { kind: "failure", value: { cwdRepo, openPrs } }
    : { kind: "ok", value: { cwdRepo, openPrs } };
};

/**
 * The poller-tracked fields, read off a just-(re)built session — the two
 * drift fields `GET status` compares, plus the checks/reviewer rollup a
 * FRESH track seeds `poller`'s `latest` with directly (see `Poller.track`):
 * `track` only applies `baseline` as `latest` when the baseline is actually
 * fresh (a new open or a post-refresh rebuild), so this can never clobber a
 * warmer value the poll loop observed since the PR was last accessed — a
 * repeat, same-baseline `track` call short-circuits before touching
 * `latest` at all. Exported for direct unit-testing of the `GET .../status`
 * route's baseline wiring.
 */
export const statusBaseline = (session: GitHubSession): PrStatus => ({
  headOid: session.pr.head,
  updatedAt: session.pr.updatedAt,
  checks: session.pr.checks,
  review: wireReview(session.pr.review),
  lifecycle: session.pr.lifecycle,
  prState: WIRE_STATES[session.pr.state],
  isDraft: session.pr.draft ?? false,
  // Seeds `PrActivityPayload.title` from the moment a session is built, so a
  // tracked tab's card/label has a live title before the first poll tick.
  // Absent (not an explicit `undefined`) when the session has no title to give
  // — the same "no spurious own key" care every optional field here takes.
  ...(session.pr.title ? { title: session.pr.title } : {}),
  assignees: session.pr.assignees,
  // Absent, never `""`: `diffStatus` only compares `baseRefName` when BOTH
  // sides are defined, and an empty string is "defined" — a session or a
  // `gh` that answered nothing here would otherwise fabricate a
  // `retarget "" → main` on the very first poll tick.
  ...(session.pr.baseBranch ? { baseRefName: session.pr.baseBranch } : {}),
});

/**
 * `poller.checks(ref)`'s `lifecycle.merged.into` is `gh pr view`'s
 * `baseRefName` (`pollObservationFrom`/`statusBaseline` above, which cannot
 * know the stack — they only read one PR's own fields, see their own docs).
 * For a stacked PR that is the layer's own base (e.g. `layer-1`), not the
 * trunk GitHub actually rebased and merged onto (`stack.baseRefName`, e.g.
 * `main`). Only `mergeStackedAsync`'s own response is corrected with this:
 * the poller's tracked state is left alone, so a later plain poll tick's
 * `lifecycle` still carries whatever `gh` reports for the header tooltip
 * (§5.4's known F16 gap already covers that "current baseRefName" caveat).
 */
/** The key an engine's last-announced completed-run fingerprint is stored under, per PR and commit. */
const fingerprintKey = (ref: PrRef, commit: string): string => `${legacyKey(ref)}@${commit}`;

/** Deletes the keys `owns` selects from a per-PR controller map or set. */
const deleteKeys = (
  keyed: Map<string, unknown> | Set<string>,
  owns: (key: string) => boolean,
): void => {
  for (const key of keyed.keys()) if (owns(key)) keyed.delete(key);
};

/** An engine's session bindings, as tests drive them. */
export interface SessionIdentitiesHook {
  identityOf(ref: PrRef): SessionIdentity | undefined;
  /** The binding and its record alone (no per-PR reset): reproduces a race's outcome. */
  bind(ref: PrRef, identity: SessionIdentity): void;
  /** `PUT …/acting`'s switch: single-flight with resolution; refused when not usable. */
  rebind(ref: PrRef, identity: SessionIdentity): Promise<void>;
  notice(ref: PrRef): TabNotice | null;
  servedBy(ref: PrRef): IdentityContext | null;
  /** The context background work on the PR reads as (`SessionBindings.contextOf`). */
  contextOf(ref: PrRef): IdentityContext;
  /** A window's tab identities, as an accepted presence hands them over. */
  noteRemembered(window: string, acting: ReadonlyMap<string, string>): void;
  /** The PR's live binding incarnation (`SessionBindings.incarnationOf`): reads only. */
  incarnationOf(ref: PrRef): BindingIncarnation | null;
  /** The PRs bound, and those with a served record on a live context (S4-05's registries). */
  retained(): { bound: PrRef[]; served: PrRef[] };
  /**
   * The deps an open of `ref` builds with: its recorded context's. A PR no request has
   * resolved yet is recorded first, as a header-less request would record it.
   */
  boundDepsOf(ref: PrRef): BoundDeps;
}

/** An engine's per-PR controller state, keyed by `legacyKey` (or `legacyKey@commit`), as tests inspect it. */
export interface ServerControllersHook {
  boundedAckTokens: Map<string, string>;
  lastCompletedFingerprints: Map<string, string>;
  reviewRefreshFailing: Set<string>;
  rollupRefreshFailing: Set<string>;
  inFlightReviewRefreshes: Map<string, Promise<void>>;
  /** Keyed by `owner/repo#n`: writes parked behind the PR's pending-review lock. */
  pendingReviewWaiters: ReadonlyMap<string, ReadonlySet<unknown>>;
}

/** A ledger write's receipt: the revision its answer names. */
const ledgerReceipt = ({ committed }: { committed: number }): WriteReceipt => ({ committed });

const revisionOf = (req: IncomingMessage): string | undefined => {
  const header = req.headers["x-purr-account"];
  if (header === undefined || header === null || header === "") {
    return undefined;
  }
  const revision = (Array.isArray(header) ? header[0] : header)?.trim();
  return revision || undefined;
};

/**
 * Stamps a PR answer with the binding it was read under: its user's identity key on `host`
 * (`SERVED_IDENTITY_HEADER`) and its incarnation (`BINDING_INCARNATION_HEADER`).
 */
const stampBinding = (res: ServerResponse, host: string, live: BindingIncarnation): void => {
  const served = identityKey(host, live.identity.userId);
  if (served !== undefined) res.setHeader(SERVED_IDENTITY_HEADER, served);
  res.setHeader(BINDING_INCARNATION_HEADER, live.incarnation);
};

/**
 * The identity a PR request names (`X-Purr-Identity`: the tab's), if any: an identity key for
 * `host` (`github:<host>:<encoded userId>`), read by `userIdOfKey`. The whole value must be
 * header-safe (`isHeaderSafeId`: at most 256 characters); one that is not, or a key that is
 * invalid or names another host, is refused.
 */
const namedIdentityOf = (req: IncomingMessage, host: string): SessionIdentity | undefined => {
  const header = req.headers["x-purr-identity"];
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!value) return undefined;
  if (!isHeaderSafeId(value)) {
    throw new BadRequest("X-Purr-Identity: not a header-safe id of at most 256 characters");
  }
  const named = userIdOfKey(value, host);
  if ("refused" in named) throw new BadRequest(`X-Purr-Identity: ${named.refused}`);
  return { userId: named.userId };
};

/**
 * The user ids a request's identity keys name on `host` (`userIdOfKey`), in order, leaving out a
 * value that is no key for this host: a filter or a routing hint, never an error.
 */
const userIdsOfKeys = (values: readonly string[], host: string): string[] =>
  values.flatMap((value) => {
    const named = userIdOfKey(value, host);
    return "userId" in named ? [named.userId] : [];
  });

/**
 * Every `via` param on `GET …/acting` (identity keys, as the user ids they name), deduped;
 * undefined when none. Not capped here: routing keeps only the entries that are candidates (a
 * bounded set), so a flood of unknown ids cannot push a real one out.
 */
const routeViaOf = (url: URL, host: string): readonly string[] | undefined => {
  const ids = userIdsOfKeys(url.searchParams.getAll("via"), host);
  return ids.length === 0 ? undefined : [...new Set(ids)];
};

/** The user an account serves while not signed out; null while it is signed out. */
const servingOf = (acct: Account): string | null =>
  acct.state().kind === "signed-out" ? null : acct.servedUserId();

const checkRevision = (acct: Account, revision: string | undefined): void => {
  if (revision !== acct.revision()) {
    throw new AccountChangedError("account changed");
  }
};

/** The binding incarnation a write names (`X-Purr-Incarnation`), if any. */
const namedIncarnationOf = (req: IncomingMessage): string | undefined => {
  const header = req.headers[BINDING_INCARNATION_HEADER.toLowerCase()];
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  return value || undefined;
};

/**
 * Admits a PR write at the binding incarnation it names (`X-Purr-Incarnation`), which must be the
 * PR's live one (`live`) or it is refused as `rebound`. A write naming none (its tab knew none)
 * passes. Every PR write is held to it, a local one (a mark, a check, an Undo) included; a
 * GitHub or account write through `admitMutation`.
 */
const admitIncarnation = (req: IncomingMessage, live: BindingIncarnation | null): void => {
  const incarnation = namedIncarnationOf(req);
  if (incarnation !== undefined && incarnation !== live?.incarnation) throw new ReboundError();
};

/**
 * Admits a PR write as `acct`, the PR's bound identity's account: at the revision it names
 * (`X-Purr-Account`), and at the binding incarnation it names (`admitIncarnation`).
 * A write naming no incarnation (its tab knew none) is held to its revision alone.
 */
export const admitMutation = async (
  acct: Account,
  rootGh: GitHub,
  req: IncomingMessage,
  live: BindingIncarnation | null,
): Promise<{ lease: Lease; github: GitHub }> => {
  const revision = revisionOf(req);
  if (!revision) {
    throw new BadRequest("missing X-Purr-Account header", "account-revision-required");
  }
  const lease = await acct.lease();
  checkRevision(acct, revision);
  admitIncarnation(req, live);
  // Spec §13: nothing posts on an unconfirmed source; reads are untouched. The transport's
  // rule: a current lease with a principal is unwritable only while unconfirmed.
  if (lease.kind === "current" && lease.principal !== null && !lease.writable) {
    throw new AccountUnconfirmedError("account is not confirmed");
  }
  if (!lease.writable) {
    throw new AccountNotWritableError("account is not writable");
  }
  return { lease, github: rootGh.withLease(lease) };
};

/**
 * Admits a request that spends or changes something of `live`'s without writing to GitHub: it
 * must name the account revision, the identity and the binding incarnation it was made in. Unlike
 * a PR write, one that names none of them is refused, not let through; a scoped read that names
 * another identity is refused before it gets here.
 */
const requireNamedBinding = (
  req: IncomingMessage,
  host: string,
  live: BindingIncarnation,
): void => {
  const revision = revisionOf(req);
  if (revision === undefined) {
    throw new BadRequest("missing X-Purr-Account header", "account-revision-required");
  }
  if (namedIdentityOf(req, host) === undefined) throw new BadRequest("missing X-Purr-Identity");
  if (namedIncarnationOf(req) === undefined) {
    throw new BadRequest(`missing ${BINDING_INCARNATION_HEADER}`);
  }
  checkRevision(live.ctx.account, revision);
  admitIncarnation(req, live);
};

/**
 * Sign-in starts without an authenticated principal (when signed out there is no
 * revision to protect). However, if the client sends an X-Purr-Account header
 * (e.g. from an existing session switching accounts), a stale revision must still be refused with 409.
 */
const rejectStaleRevision = (acct: Account, req?: IncomingMessage): void => {
  if (!req) return;
  const revision = revisionOf(req);
  if (revision !== undefined) {
    checkRevision(acct, revision);
  }
};

/** One stored identity as the auth answer and the tabs' choices show it. */
interface StoredIdentityStatus {
  userId: string;
  login: string;
  label: string | null;
  color: IdentityTone;
  canAct: boolean;
  /** `IdentityPayload.status` (`IdentityCensus.statusOf`). */
  status: IdentityStatus;
  /** Its live pinned context offers a keychain Try again (the auth answer names it). */
  keychainRetry: boolean;
}

/** The same tab choices: who is stored, as whom they show, and who can act. */
const sameIdentityChoices = (
  a: readonly StoredIdentityStatus[],
  b: readonly StoredIdentityStatus[],
): boolean =>
  a.length === b.length &&
  a.every(
    (entry, i) =>
      entry.userId === b[i]?.userId &&
      entry.login === b[i]?.login &&
      entry.label === b[i]?.label &&
      entry.color === b[i]?.color &&
      entry.canAct === b[i]?.canAct,
  );

/** The same auth answer for every stored identity: its choices, its status, its keychain. */
const sameIdentityStatuses = (
  a: readonly StoredIdentityStatus[],
  b: readonly StoredIdentityStatus[],
): boolean =>
  sameIdentityChoices(a, b) &&
  a.every(
    (entry, i) => entry.status === b[i]?.status && entry.keychainRetry === b[i]?.keychainRetry,
  );

/**
 * The set of logins that count as "you" for a status list (`youLogins`), as one comparable
 * key (case and order do not matter); null with one stored.
 */
const youOfStatuses = (statuses: readonly StoredIdentityStatus[]): string | null =>
  statuses.length >= 2
    ? JSON.stringify([...new Set(statuses.map((status) => status.login.toLowerCase()))].toSorted())
    : null;

const identitiesPayload = (acct: Account): ByUserId<IdentityPayload>[] =>
  acct.identities().map((identity) => ({
    userId: identity.userId,
    login: identity.login,
    source: identity.source,
    status: acct.identityStatus(identity.userId),
    confirmed: identity.confirmed,
    color: identity.color,
    label: identity.label ?? null,
  }));

const authPayload = (
  acct: Account,
  capabilities: ProviderCapabilities,
  df?: DeviceFlowManager,
): AuthPayloadRead => {
  const state = acct.state();
  const revision = acct.revision();
  const profile = acct.host();
  const host = profile.host;
  // Navigation only; `host` stays what storage, accounts and asset reads key on.
  const webOrigin = canonicalWebOrigin(profile.web);
  const credentialStorage = acct.credentialStorage();
  const device = df ? df.snapshot() : null;
  const appAvailable = df ? df.appAvailable() : false;
  const identities = identitiesPayload(acct);
  // Signed out, nothing can be written, so there is nothing to confirm.
  const confirmed = state.kind === "signed-out" || acct.confirmed();
  if (state.kind === "signed-in") {
    return {
      revision,
      state: "signed-in",
      reason: null,
      ...(state.warning ? { warning: state.warning } : {}),
      ...(state.keychainRetry ? { keychainRetry: true as const } : {}),
      source: state.source,
      // The configured host, validated at startup, as every other state reports: the client builds
      // avatar URLs from it, so a saved principal naming another host must not redirect them.
      host,
      webOrigin,
      login: state.principal.login,
      credentialStorage,
      device,
      appAvailable,
      identities,
      capabilities,
      confirmed,
    };
  }
  if (state.kind === "unverified") {
    return {
      revision,
      state: "unverified",
      reason: null,
      source: state.source,
      host,
      webOrigin,
      login: null,
      credentialStorage,
      device,
      appAvailable,
      identities,
      capabilities,
      confirmed,
    };
  }
  return {
    revision,
    state: "signed-out",
    reason: state.reason,
    ...(state.error ? { error: state.error } : {}),
    ...(state.keychainRetry ? { keychainRetry: true as const } : {}),
    source: null,
    host,
    webOrigin,
    login: null,
    credentialStorage,
    device,
    appAvailable,
    identities,
    capabilities,
    confirmed,
  };
};

/** What every auth route answers for a changed account or a busy credential lock. */
const authRouteError = (err: unknown): unknown => {
  if (err instanceof AccountChangedError) return new AuthAccountChangedError();
  if (err instanceof CredentialLockBusyError) {
    return new BadRequest("Another purr is updating your sign-in. Try again.", "lock-busy");
  }
  return err;
};

/** A sign-in route's answer: the auth payload plus the source of the identity it replaced. */
const signInPayload = (auth: AuthPayload, replaced: StoredIdentity | null): SignInPayload => ({
  ...auth,
  replaced: replaced === null ? null : { source: replaced.source },
});

/** The viewer's pending review, and whether the lookup created it. */
type PendingOrCreated = { id: string | null; body: string; created: boolean };

/** The pending review `create` would start, got where it already exists, inside its writer's lock. */
type PendingReviewOf = (create: (() => Promise<string>) | null) => Promise<PendingOrCreated>;

/**
 * The viewer's pending review on a change: the existing one, or the one `create` makes (its id) —
 * `create` null means "don't create" (`id` null then). A create that loses to a review started
 * since the lookup (`ReviewAlreadyPendingError`) answers that review instead of failing. `created`
 * says which happened: a create may carry content (a comment at an earlier commit, a body) that
 * an existing review still needs added. The caller holds the change's lock: THE one place purr
 * creates a pending review.
 */
const pendingOrCreate = async (
  change: ChangeOperations,
  create: (() => Promise<string>) | null,
): Promise<PendingOrCreated> => {
  const pending = await change.pendingReview();
  if (pending) return { ...pending, created: false };
  if (!create) return { id: null, body: "", created: false };
  try {
    return { id: await create(), body: "", created: true };
  } catch (error) {
    if (!(error instanceof ReviewAlreadyPendingError)) throw error;
    const raced = await change.pendingReview();
    if (!raced) throw error;
    return { ...raced, created: false };
  }
};

/** The viewer's pending review, started empty when there is none; answers its id. */
const startedPendingReview = async (
  change: ChangeOperations,
  pendingOf: PendingReviewOf,
): Promise<string> => {
  const { id } = await pendingOf(() => change.startReview({}));
  if (id === null) throw new Error("no pending review was created");
  return id;
};

/**
 * Adds one comment to the viewer's pending review. With no pending review yet, a LINE comment
 * starts the review AND its thread in one write, so a line the provider refuses
 * (`LineOutsideDiffError`) leaves no empty pending review behind. A FILE comment gets-or-creates
 * the review first, apart from its own write: the comment is committed only once it is added.
 */
const addToPendingReview = async (
  change: ChangeOperations,
  input: AddReviewThreadInput,
  pendingOf: PendingReviewOf,
): Promise<void> => {
  if (input.subjectType === "FILE") {
    // Starting the review is not adding the comment: its mutation is settled apart, so the
    // write's outcome (a request's, an outbox replay's) is the comment's alone.
    const reviewId = await runWithMutationAttempt(createMutationAttempt(), () =>
      startedPendingReview(change, pendingOf),
    );
    await change.addToReview(reviewId, input);
    return;
  }
  const pending = await pendingOf(() => change.startReview({ comments: [input] }));
  if (pending.created) return;
  if (pending.id === null) throw new Error("no pending review was created");
  await change.addToReview(pending.id, input);
};

/**
 * A review (not single) comment at an earlier commit of the change — see src/commitAnchor.ts.
 * With no pending review yet, the review starts AT the commit, ranges included. Joining an
 * existing one takes single lines only (the shared `commentModes` rule).
 */
const addToPendingReviewAt = async (
  change: ChangeOperations,
  commit: string,
  input: outbox.OutboxCommentInput & { subjectType: "LINE" },
  pendingOf: PendingReviewOf,
): Promise<void> => {
  const { path, line, side, startLine, startSide, body } = input;
  const lineInput = {
    path,
    subjectType: "LINE" as const,
    line,
    side,
    ...(startLine === undefined ? {} : { startLine, startSide: startSide ?? side }),
    body,
  };
  const pending = await pendingOf(() => change.startReviewAt(commit, lineInput));
  if (pending.created || pending.id === null) return;
  requireJoinableAtCommit(input);
  await change.addToReviewAt(pending.id, commit, lineInput);
};

const acknowledgeReviewWrite = (entry: SessionEntry, ref: PrRef) => {
  const change = githubChangeRef(entry.session.account.host().host, ref);
  const stamp = { epoch: entry.reviewEpoch, revision: nextReviewRevision(change) };
  entry.reviewPayloadStale = true;
  entry.reviewStaleGen++;
  return stamp;
};

export type ReviewPayloadUpdateOutcome = "adopted" | "offline-fallback" | "superseded" | "failed";

export interface RefreshViewerStateDeps {
  account: Account;
  connectivity: Connectivity;
  github: GitHub;
  baseChangeDeps?: BaseChangeDeps;
  scopeDeps?: ScopeDeps;
  /** The host's "you" set, as every `ReviewDeps` carries it. */
  youLogins: review.ReviewDeps["youLogins"];
  /** What the PR's provider supports, as every `ReviewDeps` carries it. */
  capabilities: ProviderCapabilities;
  disposerScope?: DisposerScope;
  /** The PR as a log line names it. */
  prName?: (ref: PrRef) => string;
  useSessionCache?: boolean;
  sessionCacheDeps?: SessionCacheDeps;
  sessions: SessionManager;
  getReviewPayload: (s: GitHubSession, reconcile?: boolean) => Promise<ReviewPayload>;
  onReviewAdopted?: (session: GitHubSession, payload: ReviewPayload) => void;
}

export const refreshViewerState = async (
  ref: PrRef,
  entry: SessionEntry,
  deps: RefreshViewerStateDeps,
): Promise<ViewerRefreshOutcome> => {
  const gen = deps.account.generation();
  const session = entry.session;
  // The "you" set this read answers for, saved with the baseline (not the set current at the
  // save), so a restart still sees a mismatch.
  const you = deps.youLogins?.();
  // Until the last-review read answers, only the account; then its own currency too (a read
  // finished after the "you" set changed is stale and leaves the session dirty).
  let readCurrent: (() => boolean) | null = null;
  const isStale = () =>
    deps.account.generation() !== gen ||
    deps.sessions.peekEntry(ref) !== entry ||
    (readCurrent !== null && !readCurrent());
  const failureOutcome = (err?: unknown): ViewerRefreshOutcome =>
    err instanceof AccountChangedError || err instanceof SignedOutError || isStale()
      ? "stale"
      : "failed";

  try {
    // 2. Prepares scope state without installing viewer fields
    const lastReviewResult = await review.readLastReview(session, {
      github: deps.github,
      connectivity: deps.connectivity,
      baseChangeDeps: deps.baseChangeDeps,
      scopeDeps: deps.scopeDeps,
      scope: deps.disposerScope,
      youLogins: deps.youLogins,
      capabilities: deps.capabilities,
    });
    if (lastReviewResult.kind === "failed") {
      return failureOutcome();
    }
    readCurrent = lastReviewResult.isCurrent;

    const readSeq = nextReviewRevision(githubChangeRef(session.account.host().host, ref));
    const payload = await deps.getReviewPayload(session, true);
    if (payload.offline) {
      return failureOutcome();
    }

    if (isStale()) {
      return "stale";
    }

    // 3. Publish in one step
    let installed = false;
    const curState = deps.account.state();
    const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
    const viewerLogin =
      lastReviewResult.viewerLogin ?? (curPrincipal ? curPrincipal.login : undefined);
    const lastReview = lastReviewResult.kind === "found" ? lastReviewResult.lastReview : null;
    const reviewCommits =
      lastReviewResult.kind === "found" ? lastReviewResult.reviewCommits : undefined;
    const reviewCommitsBefore =
      lastReviewResult.kind === "found" ? lastReviewResult.reviewCommitsBefore : undefined;

    const pub = await session.ledger.publish({
      expectCurrent: session,
      stillCurrent: () => !isStale(),
      install: () => {
        session.principal = curPrincipal ?? undefined;
        session.viewerLogin = viewerLogin;
        session.lastReview = lastReview;
        session.reviewCommits = reviewCommits;
        session.reviewCommitsBefore = reviewCommitsBefore;
        // A read begun before a newer adopted one (an own write's re-read)
        // must not replace it: the latest-started read wins.
        if (readSeq > entry.reviewAdoptedSeq) {
          entry.reviewAdoptedSeq = readSeq;
          entry.reviewPayload = {
            ...payload,
            stamp: { epoch: entry.reviewEpoch, revision: readSeq },
          };
          entry.reviewPayloadStale = false;
          deps.onReviewAdopted?.(session, entry.reviewPayload);
        }
        entry.viewerStale = false;
        installed = true;
      },
    });

    if (!installed || pub.abandoned) {
      return "stale";
    }

    // 4. Persist through writer context
    if (deps.useSessionCache !== false) {
      const host =
        session.account?.host().host ?? session.principal?.host ?? deps.account.host().host;
      const writeRes = sessionCache.saveSession(
        ref,
        session,
        payload,
        host,
        {
          ...(deps.sessionCacheDeps ?? sessionCache.defaultSessionCacheDeps),
          account: deps.account,
        },
        {
          principal: curPrincipal,
          generation: gen,
          viewerStale: false,
          you,
        },
      );
      if (writeRes.outcome === "disk-failed") {
        console.error(
          `purr: failed to save session cache for ${(deps.prName ?? legacyKey)(ref)}:`,
          writeRes.error,
        );
      }
    }

    // 5. Viewed import with untouched-file check and guarded publication
    try {
      await review.importViewedStates(session, {
        github: deps.github,
        connectivity: deps.connectivity,
        baseChangeDeps: deps.baseChangeDeps,
        scopeDeps: deps.scopeDeps,
        account: deps.account,
        scope: deps.disposerScope,
        youLogins: deps.youLogins,
        capabilities: deps.capabilities,
      });
    } catch {
      // Best effort
    }

    return "published";
  } catch (error) {
    return failureOutcome(error);
  }
};

export const triggerViewerRefresh = (
  ref: PrRef,
  entry: SessionEntry,
  account: Pick<Account, "generation">,
  refreshFn: (ref: PrRef, entry: SessionEntry) => Promise<ViewerRefreshOutcome>,
  now: () => number = () => Date.now(),
): void => {
  if (!entry.viewerStale) return;
  const curGen = account.generation();
  const existingFlight = entry.viewerRefresh;
  const isSameGenFlight = existingFlight && existingFlight.generation === curGen;
  const recentAttemptSameGen =
    entry.lastViewerRefreshGeneration === curGen &&
    entry.lastViewerRefreshAttemptAt !== undefined &&
    now() - entry.lastViewerRefreshAttemptAt < 60_000;

  if (isSameGenFlight || recentAttemptSameGen) return;

  const flightGen = curGen;
  entry.lastViewerRefreshGeneration = flightGen;
  entry.lastViewerRefreshAttemptAt = now();
  const flightPromise = refreshFn(ref, entry);
  const flightRecord = {
    generation: flightGen,
    entry,
    promise: flightPromise,
  };
  entry.viewerRefresh = flightRecord;

  const cleanup = () => {
    if (entry.viewerRefresh === flightRecord) {
      entry.viewerRefresh = undefined;
    }
  };

  void flightPromise.then(
    () => cleanup(),
    () => cleanup(),
  );
};

/**
 * The PR a per-PR controller key names. Keys are `legacyKey`, `legacyKeyAsGiven` or the pending-review
 * lock's `owner/repo#n`, or `legacyKey@commit`.
 */
const refOfControllerKey = (key: string): PrRef => refOfPrKey(key.split("@", 1)[0]!);

/** A session-cache write as `account` is now: its principal, generation, and "you" set. */
const cacheWriteContext = (
  account: Account,
  viewerStale: boolean,
  you?: readonly string[],
): sessionCache.SessionWriteContext => {
  const state = account.state();
  return {
    principal: state.kind === "signed-in" ? state.principal : null,
    generation: account.generation(),
    viewerStale,
    ...(you ? { you } : {}),
  };
};

/**
 * How old what purr knows of a PR's stack may be: to list it, as old as the tabs show it; to read
 * another PR because it is in it, much less.
 */
const STACK_LISTED_MS = 10 * 60_000;
const STACK_READ_MS = 60_000;

/** What the process has once, whichever host a change is on. Nothing in it names a host. */
export interface SharedServices {
  /** Who owns each change, of every host and provider: an engine asks for its own host's part. */
  readonly owners: PrOwners;
  /** The windows' event streams: each window has one, whatever hosts its tabs are on. */
  readonly events: EventBroker;
  /** The handlers and caches any provider's change is served through, keyed by the change. */
  readonly services: ChangeServices;
  /** The conversations with a model about any change, and how their routes are served. */
  readonly conversations: ChangeConversations;
  /** Moved-block detection and its workers: an engine drops what rests on a clone that went. */
  readonly moves: Pick<MoveService, "clearCache">;
  /** The writes sent under an operation id, recorded in the ledgers `owners` holds. */
  readonly operations: ChangeOperationRecords;
  /** The clones' janitor: the disk and its budget are the machine's. Absent when none runs. */
  readonly storage: StorageJanitor | undefined;
  /**
   * Makes the history downloads of an engine that is given none (`EngineOptions.deepen`), through
   * its client and for as long as `scope`. Absent when nothing is downloaded in the background.
   */
  readonly deepenerFor: ((github: GitHub, scope: DisposerScope) => Deepener) | undefined;
  /**
   * Who "you" are on the changes no host serves, by provider (`AuthPayload.subjects`): data, so
   * an engine asks nothing of local changes. Empty when no local provider is registered.
   */
  readonly localSubjects: Readonly<Record<string, string[]>>;
  /** A PR of `host` as a log line names it: with its server when purr has several. */
  readonly prLabel: (host: string, ref: PrRef) => string;
  /**
   * What goes before a PR's name in a log line that spells it another way than `prLabel`: the
   * server and a slash when purr has several, else nothing.
   */
  readonly logPrefix: (host: string) => string;
  /** Whether purr has several servers: a scope's label then says which one it is on. */
  readonly several: () => boolean;
  /**
   * What an engine says of the launch (`Engine.launchOutcome`, `Engine.startedIn`) may be another
   * than before: the pages are told if it is.
   */
  readonly launchChanged: () => void;
}

/** What a launch asks one host to open: a PR, or a target to resolve once the account can. */
export interface Launch {
  readonly initial: PrRef | null;
  readonly target: string | null;
  /** Why the launch's target was refused before any host was asked; every launch answer says it. */
  readonly error: { target: string; message: string } | null;
  /**
   * What the command line asked for, in place of `initial` and `target`: resolved as the launch is
   * prepared when the account is signed in, else kept as `target` is (`launchIntent`).
   */
  readonly asked?: LaunchRequest | undefined;
}

/** What came of a launch's PR: its session, or why it is not open; neither when none was named. */
export interface LaunchOpened {
  readonly session: Session | null;
  readonly refused: string | undefined;
  /** Whether what was asked for waits for an account that can act. */
  readonly kept: boolean;
}

/** One host as it is now, as its `HostEntry` says it. */
export type EngineSnapshot = Omit<Extract<HostEntry["state"], { phase: "ready" }>, "phase">;

/** A request as the server hands it to the engine that serves it. */
export interface EngineRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  /** Aborts when the client hangs up before its answer is written. */
  readonly abandoned: AbortSignal;
  /** The answer is an account's: `revision` is read, and stamped on it, as its headers go out. */
  readonly stamp: (revision: () => string) => void;
}

/** What tests read and drive of a running engine. */
export interface EngineTestHooks {
  readonly sessions: SessionManager;
  readonly poller: Poller;
  readonly identities: IdentityContexts;
  readonly sessionIdentities: SessionIdentitiesHook;
  readonly controllers: ServerControllersHook;
  readonly mergeOps: MergeOpReconciler;
  readonly mergeService: MergeService;
  readonly mergesInFlight: Map<string, MergeHold>;
}

/** What a list says of a host nobody is signed in to, without asking it. */
const signedOutRemote = (): RemoteSearchState => ({
  status: "error",
  code: "signed-out",
  message: new SignedOutError().message,
});

/**
 * One host, served. `HostAnswers` is what the install's routes ask of it; the rest is what the
 * server does with an engine: start and end it, and hand it the requests that are its host's.
 */
export interface Engine extends HostAnswers {
  /** The default account's revision, which an answer naming no other account is stamped with. */
  revision(): string;
  /** The default account, as the answer to a failed request names it. */
  errorAccount(): ErrorAccount;
  /** The default account, as the usage report reads and follows it. */
  readonly reportedAccount: ReportedAccount;
  /** The answer to a failure of the host's network, its connection having been told. */
  unreachable(error: unknown): { error: string; offline: true };

  /** The host's route `key`, which names no change. It answers its own failure. */
  hostRoute(key: HostRouteKey): RouteHandler;
  /** The host's accounts and its connection as they are now: GitHub is asked nothing. */
  snapshot(): EngineSnapshot;
  /**
   * What came of the launch here, as far as it is known now. Reading it changes nothing: a
   * failure stays.
   */
  launchOutcome(): LaunchOutcomePayload;
  /**
   * The repository on this host of the directory purr was started in: null outside a clone, and
   * in one of another host, and until the clone's remotes have been read, which nothing waits
   * for. As they spell it until GitHub has said what it calls the repository, then so, or null
   * while that is one it doesn't know for this account. Asks GitHub nothing.
   */
  startedIn(): string | null;
  /**
   * Looks up what a page that opens may still lack, and waits for none of it; the pages are told
   * of what changes.
   *
   * What GitHub calls the repository of `startedIn`, which may have been renamed. It is asked once
   * for an account that can act. A look-up that fails is tried again by a later call a minute on;
   * and from the first call on by itself, once an account can act or GitHub is reached again. When
   * GitHub doesn't know it, a later call a minute on reads the clone's remotes again, which may
   * have been corrected, and asks for what they name then.
   *
   * The clone's remotes, when they could not be read: again a minute on.
   *
   * The pull request of the branch purr was launched on, when it had none: it may have been
   * created since. Not while one is looked up, nor within ten seconds of the last look-up's end:
   * the pages read the launch again when told of that.
   */
  lookUpForPage(): void;
  /**
   * Answers a request on the host's PR `ref`, failures included. False, with nothing sent, when
   * its route is none a PR is served.
   */
  serve(request: EngineRequest, ref: PrRef, routed: ChangeRouted | null): Promise<boolean>;
  /**
   * Answers a request whose path, `tail` once the host is named, names a user, a repository or a
   * stored clone of it (`isHostPattern`), failures included. False, with nothing sent, for any
   * other.
   */
  servePattern(request: EngineRequest, tail: string, body: unknown): Promise<boolean>;

  /**
   * Opens the launch's PR, once the server listens. Rejects when what the command line asked for
   * names no PR, and when the PR cannot be opened.
   */
  prepareLaunch(launch: Launch): Promise<LaunchOpened>;
  /**
   * Starts the outbox replay and the reach refresh: once, after `prepareLaunch`, on a server that
   * listens. Nothing once stopped, as `listening`.
   */
  start(): void;
  /** The merges left unsettled are followed again: after `start`. */
  listening(): void;
  /** Ends what would keep the server from closing: its timers, its sign-in, its reads. */
  stop(): void;
  /** Ends everything the engine holds. Safe to call again. */
  close(): void;
  /**
   * Stops following the PRs' ownership and the accounts, and protecting the host's clones, once
   * every PR has been released.
   */
  detach(): void;

  /** For tests only. */
  readonly test: EngineTestHooks;
}

/**
 * Builds the engine of the one host `account` is on, once that account has been read. Nothing is
 * opened and nothing replays until the server asks (`prepareLaunch`, `start`). Rejects as soon as
 * `givenUp` aborts. A rejection leaves nothing of the engine behind; what it was given (`github`'s
 * scope, `deepen`) stays its caller's.
 */
export const createEngine = async (
  {
    deepen: givenDeepen,
    cloneRemoteUrl,
    sessionCache: sessionCacheOption,
    annotationsCache: explicitAnnotationsCache,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    openFn: explicitOpenFn,
    mergeOpStoreOptions,
    mergeAckTimeoutMs = MERGE_ACK_TIMEOUT_MS,
    assetTimeoutMs = ASSET_TIMEOUT_MS,
    github: unadmittedRootGithub,
    connectivity,
    account: explicitAccount,
    identities: explicitIdentities,
    deviceFlow: explicitDeviceFlow,
    identityChoices: explicitIdentityChoices,
    identityReach: explicitIdentityReach,
    reachRefresh = true,
    jsonFs,
    capabilities: capabilitySource = providerCapabilities,
  }: EngineOptions,
  {
    owners,
    events: eventBroker,
    services,
    conversations,
    moves: moveService,
    operations,
    storage,
    deepenerFor,
    localSubjects,
    prLabel,
    logPrefix,
    several,
    launchChanged,
  }: SharedServices,
  givenUp?: AbortSignal,
): Promise<Engine> => {
  const account = engineAccount({ account: explicitAccount, github: unadmittedRootGithub });
  /** The engine's one host, read once: an account answers the profile it was made with for good. */
  const hostProfile = account.host();
  const { host } = hostProfile;
  /** What the host's provider supports: its column, for every PR, read and route. */
  const hostCapabilities = (): ProviderCapabilities => capabilitySource(host);
  if (explicitIdentities && explicitIdentities.default.account !== account) {
    throw new Error("identity contexts must be built over the server's account");
  }
  // Else one host's PR would be read from the other's, under this one's name.
  for (const client of [unadmittedRootGithub, explicitIdentities?.default.github]) {
    if (client && client.account !== account) {
      throw new Error(`the engine of ${host}: its client must read as its own account`);
    }
  }
  /** What lives as long as the engine: disposed by its `close`, never by the server's own scope. */
  const engineScope = createDisposerScope();
  /** Ends what is left of an engine that could not be made; let go of once one is. */
  using unlessMade = new DisposableStack();
  unlessMade.defer(() => engineScope.dispose());
  let complete = false;
  if (unadmittedRootGithub.scope) {
    engineScope.add(() => {
      if (complete) unadmittedRootGithub.scope?.dispose();
    });
  }
  const deepen = givenDeepen ?? deepenerFor?.(unadmittedRootGithub, engineScope);
  const identities =
    explicitIdentities ??
    createIdentityContexts({
      default: { account, github: unadmittedRootGithub, scope: engineScope },
    });
  const openIdentityChoices =
    explicitIdentityChoices ??
    (() =>
      fileIdentityChoices(
        join(storageRoot("state", host), IDENTITY_CHOICES_FILE),
        jsonFs ? { fs: jsonFs } : undefined,
      ));
  let openedIdentityChoices: IdentityChoices | undefined;
  const identityChoices = (): IdentityChoices => (openedIdentityChoices ??= openIdentityChoices());
  const openIdentityReach =
    explicitIdentityReach ??
    (() =>
      fileIdentityReach(
        join(storageRoot("state", host), IDENTITY_REACH_FILE),
        jsonFs ? { fs: jsonFs } : undefined,
      ));
  let openedIdentityReach: IdentityReachStore | undefined;
  /**
   * The persisted reach, opened once; every caller first asks the census (`severalActing`
   * before reach work, `severalStored` before showing what it holds): one stored identity
   * never opens it.
   */
  const identityReach = (): IdentityReachStore => (openedIdentityReach ??= openIdentityReach());
  /** How many identities are stored and can act, asked at each use (src/identityContexts.ts). */
  const census = () => identityCensus(identities);
  /**
   * The stored identities whose live pinned context offers a keychain Try again: refused (the
   * census's `keychain-refused`), or signed in with a rotation the keychain would not save. The
   * default's own is in its account state. None with one identity (no pinned context).
   */
  const keychainRetryUserIds = (): string[] =>
    identities.live().flatMap((ctx) => {
      if (ctx.kind === "default") return [];
      const state = ctx.account.state();
      return "keychainRetry" in state && state.keychainRetry === true ? [ctx.kind.pinned] : [];
    });
  /**
   * `AuthPayload.you`'s value, and every `ReviewDeps`' `youLogins` (spec §4, "you" means all
   * your identities): every stored identity's login, in stored order, whenever two or more
   * identities are stored (even if one currently needs sign-in, so its PRs and reviews still
   * count as yours); else undefined, so one identity reads and answers exactly as before. Read
   * at each use: a changed identity set takes effect at a PR's next last-review read.
   */
  const youLogins = (): string[] | undefined => {
    const { stored, severalStored } = census();
    return severalStored ? stored.map((identity) => identity.login) : undefined;
  };
  /** The login `userId` is stored with; null when it is not stored. */
  const storedLoginOf = (userId: string | null): string | null =>
    account.identities().find((stored) => stored.userId === userId)?.login ?? null;
  // Built as the engine starts (below); null with `reachRefresh: false`.
  let reachController: ReachController | null = null;
  const router = createRouter({
    contexts: identities,
    choices: identityChoices,
    reach: identityReach,
    onSurprise: (ctx, event) => reachController?.surprise(ctx, event),
    onClearedSso: (owner) => publishPrActingUnder([owner]),
  });
  /** The GitHub PR `ref` on this host, as what hosts share names it. */
  const changeOnHost = (ref: PrRef): ChangeRef => githubChangeRef(host, ref);
  /** The PR `ref`, and the PR of key `key`, as a log line names it. */
  const labelOf = (ref: PrRef): string => prLabel(host, ref);
  const labelOfKey = (key: string): string => labelOf(refOfPrKey(key));
  let migratingPublished: string[] | null = null;
  let defaultMigration: { generation: number; keys: readonly string[] } | null = null;
  // Both hooks run only once a request or an account change reaches the bindings, after the
  // engine below has defined what they call.
  const publishPrActing = (ref: { owner: string; repo: string; number: number }): void => {
    migratingPublished?.push(legacyKey(ref));
    eventBroker.publishPrActing(changeOnHost(ref));
  };
  /**
   * The bound PRs under `logins` (their owners, lowercased) re-read their acting answer: its
   * `needsAuthorising` for their owner changed.
   */
  const publishPrActingUnder = (logins: Iterable<string>): void => {
    const lowered = new Set([...logins].map((owner) => owner.toLowerCase()));
    if (lowered.size === 0) return;
    for (const ref of bindings.boundRefs()) {
      if (lowered.has(ref.owner.toLowerCase())) publishPrActing(ref);
    }
  };
  const bindings = createSessionBindings(
    identities,
    {
      leave: (ref, from) => {
        leavePr(ref, from);
        conversations.sweep();
      },
      changed: (ref) => {
        publishPrActing(ref);
        conversations.sweep();
      },
      // A window shows a tab for the PR: it leases it (`PUT /api/presence`).
      shown: (ref) => hostOwners.leased(ref),
      // A session open or opening keeps its PR's binding (S4-05).
      sessionKeys: () => new Set(sessions.openRefs().map(legacyKey)),
      windowLive: (window) => owners.windowLive(window),
      // The one re-read signal for a PR whose background context moved: what the poller holds
      // for it goes, it is read again as its new identity (one batch per identity, through the
      // tier's budget gate), and its tabs re-read their acting answer. Only a PR whose identity
      // the poller had stored, or was reading (the forget drops that read), is read again here:
      // one never read holds nothing stale, and its first read (the tab strip's, a poll) already
      // goes to its new identity, so reading it now would spend a request on every switch.
      backgroundMoved: (refs) => {
        const reread = refs.filter(
          (ref) => poller.identityRecord(ref) !== null || poller.identityTier.reading(ref),
        );
        poller.forgetAccountState(refs);
        if (reread.length > 0) void poller.identityTier.ensure(reread, "route").catch(() => {});
        for (const ref of refs) publishPrActing(ref);
      },
    },
    { router, choices: identityChoices, reach: identityReach },
  );
  let mergeService: MergeService;
  const deviceFlow = explicitDeviceFlow ?? createDeviceFlow({ account });
  /** How long after a look-up of what purr's directory is of fails it may be tried again. */
  const REPO_LOOKUP_HOLD_MS = 60_000;
  /**
   * Whether the remotes of the clone purr was started in were read, for the client to say what
   * they name (`remoteRepo`). A read that failed is held for `REPO_LOOKUP_HOLD_MS`; one that found
   * no repository of this host is final.
   */
  const remotesRead = createCache<string, "read" | "failed">(
    {
      name: "startedInRemotes",
      invalidation: { on: "never", why: "the remotes of the directory purr was started in" },
      okTtlMs: Infinity,
      failureTtlMs: REPO_LOOKUP_HOLD_MS,
      maxEntries: 1,
    },
    { scope: engineScope, now },
    () => "",
  );
  const readRemotes = async (): Promise<void> => {
    await remotesRead.get("", async () => {
      try {
        await unadmittedRootGithub.readRemoteRepo();
        return { kind: "ok", value: "read" };
      } catch {
        return { kind: "failure", value: "failed" };
      }
    });
  };
  // Begun beside the account and waited for by nothing: a host is ready without it. It rejects
  // only as the engine has closed.
  readRemotes().catch(() => {});
  // Bounded by the viewer verification timeout (`viewerTimeoutMs`, 10 s, in
  // createGitHubContext): requests must not race the initial verification
  // and observe a transient unverified state.
  await untilAborted(account.ready, givenUp);
  // Owed-Viewed records are written only while this process owns the PR (`hostOwners`, below).
  // They are named by the PR's `legacyKey`, on this host.
  const ownsPr = (key: string): boolean => hostOwners.holds(refOfPrKey(key));
  const dispatch = getOrCreateAppDispatch(unadmittedRootGithub, connectivity, {
    account,
    scope: engineScope,
    owns: ownsPr,
  });
  unlessMade.defer(() => dispatch.stop());
  // Shared answers exist once, in the default dispatch's shared part; each identity context
  // has its own viewer dispatch (spec §5.1).
  const { shared: sharedDispatch } = dispatch;
  const perIdentity = createWeakOwnerMemo((ctx: IdentityContext) => {
    const identityDispatch = getOrCreateAppDispatch(ctx.github, connectivity, {
      account: ctx.account,
      scope: ctx.scope,
      shared: sharedDispatch,
      owns: ownsPr,
    });
    // The default context's dispatch is stopped with the engine below; a pinned one also
    // when its context retires.
    if (identityDispatch !== dispatch) {
      engineScope.add(() => identityDispatch.stop());
      ctx.scope.add(() => identityDispatch.stop());
    }
    return {
      dispatch: identityDispatch,
      scopeDeps: createScopeDeps({ connectivity, account: ctx.account, scope: ctx.scope }),
    };
  });
  /**
   * The context a session belongs to: its account's, else the default (hand-built test
   * sessions carry an account of their own; sessions the engine builds always carry a context's).
   */
  const ctxOf = (session: GitHubSession): IdentityContext =>
    identities.forAccount(session.account) ?? identities.default;
  /** What a session is served as: its context, with that context's dispatch and scope deps. */
  const servedAs = (session: GitHubSession) => {
    const ctx = ctxOf(session);
    return { ctx, ...perIdentity(ctx) };
  };
  /**
   * Runs `run` on ctx's client. For a pinned ctx, throws AccountChangedError if its
   * generation moved before `run` settled. For the default ctx it is `run(ctx.github)`:
   * those answers already drop silently, the poller's by each PR's currency (which carries
   * the default's generation for a PR it serves) and the reconciler's by its own.
   */
  const fencedAs = <T>(ctx: IdentityContext, run: (gh: GitHub) => Promise<T>): Promise<T> => {
    if (ctx === identities.default) return run(ctx.github);
    const generation = ctx.account.generation();
    return run(ctx.github).then((value) => {
      if (ctx.account.generation() !== generation) throw new AccountChangedError("account changed");
      return value;
    });
  };
  /**
   * `ref`'s status, read as `ctx` (fenced), as its provider supports it; `expectedPrId` checks
   * the address still names that pull request.
   */
  const readStatus = (
    ctx: IdentityContext,
    ref: PrRef,
    options?: { expectedPrId: string },
  ): Promise<PrStatus> =>
    fencedAs(ctx, (gh) =>
      githubChangeOperations(
        gh,
        {
          repo: `${ref.owner}/${ref.repo}`,
          number: ref.number,
          ...(options === undefined ? {} : { id: options.expectedPrId }),
        },
        hostCapabilities(),
      ).status(),
    );
  /**
   * A write's lease is still current for the account of the session serving it: the
   * identity it was admitted as (spec §8.3; admission refuses another identity's session).
   */
  const requireCurrent = ({ session }: Pick<SessionEntry, "session">, lease: Lease): void => {
    if (!ctxOf(session).account.isCurrent(lease)) throw new AccountChangedError("account changed");
  };
  /**
   * A fresh GitHub read of a PR as `ctx` (begun in `generation`) succeeded: a session build or
   * rebuild, an adopted review read, a poller status read (routing reads record their own). Never
   * an answer from memory, disk or an offline fallback (spec §7, I2): the identity can see
   * `ref`'s repo, so the repo's owner leaves its SAML needs-authorising list and the bound PRs
   * under that owner re-read their acting answer. Recorded only while that generation of a
   * live `ctx` still serves, so a read begun as another user never lands as this one. With
   * fewer than two identities that can act there is no reach work, but a needs-authorising
   * warning already shown for this identity and owner (two stored, the store open) is still
   * cleared by the read; nothing else is recorded then. One stored identity: nothing.
   */
  const noteServedRead = (
    ctx: IdentityContext,
    generation: number,
    ref: PrRef,
    session?: GitHubSession,
  ): void => {
    if (!identities.isLive(ctx) || ctx.account.generation() !== generation) return;
    const { severalActing, severalStored } = census();
    if (!severalActing && (!severalStored || openedIdentityReach === undefined)) return;
    const userId = ctx.account.servedUserId();
    const stored = account.identities().find((i) => i.userId === userId);
    if (stored === undefined) return;
    if (
      !severalActing &&
      !withheldSsoOrgsOf(identityReach(), stored).some((org) => sameLogin(org.login, ref.owner))
    ) {
      return;
    }
    const repo = `${ref.owner}/${ref.repo}`;
    const resolvedSession = session ?? sessions.peek(ref);
    const knownPrivate =
      resolvedSession?.pr.isPrivate === true
        ? "private"
        : resolvedSession?.pr.isPrivate === false
          ? "public"
          : identityReach().get(stored.userId)?.privateRepos.includes(repo.toLowerCase())
            ? "private"
            : undefined;
    const { clearedSso } = identityReach().noteRepoVisible(stored.userId, repo, {
      ...(knownPrivate !== undefined ? { visibility: knownPrivate } : {}),
      ...(stored.credentialAt === undefined ? {} : { credentialAt: stored.credentialAt }),
    });
    if (clearedSso) publishPrActingUnder([ref.owner]);
  };
  /**
   * A PR route's SAML refusal, with two or more identities that can act: the reach controller
   * hears it as a surprise (it notes the org for the identity that read, and the bound PRs under
   * it re-read their acting answer). One that names no challenge URL (GraphQL's 200
   * `FORBIDDEN`) answers with the PR's owner and its validated `/orgs/<owner>/sso` link.
   * Undefined otherwise: one identity answers such a refusal as it always has, and a challenge
   * URL keeps its own host-validated answer.
   */
  const samlOwnerOf = (
    error: unknown,
    ref: PrRef,
    ctx: IdentityContext,
    generation: number,
  ): { org: string; url: string | null } | undefined => {
    // Shown to the user (it names the org to authorize), so it follows the stored set.
    if (!(error instanceof GitHubApiError) || !isSamlForbidden(error) || !census().severalStored) {
      return undefined;
    }
    const ssoOrg = ssoOrgFromError(error, ctx.account.host().host) ?? ref.owner;
    // Heard only while `ctx` still serves the PR as it did when the request resolved: a binding
    // that moved between the resolve and the open refused another identity's read.
    const session = sessions.peekEntry(ref)?.session;
    if (
      identities.isLive(ctx) &&
      ctx.account.generation() === generation &&
      bindings.servedBy(ref) === ctx &&
      (session === undefined || session.account === ctx.account)
    ) {
      reachController?.surprise(ctx, {
        owner: ssoOrg,
        repo: `${ref.owner}/${ref.repo}`,
        saml: true,
      });
    }
    if (ssoUrl(error, ctx.account.host().host) !== null) return undefined;
    return { org: ssoOrg, url: ssoAuthoriseUrl(ctx.account.host(), ssoOrg) };
  };

  /**
   * Attaches `attach` to every pinned context, those built already and those built later;
   * what it returns runs when the context retires or the engine closes. (The default
   * context's attachments are made where they always were.)
   */
  const eachPinnedContext = (attach: (ctx: IdentityContext) => () => void): void => {
    const attachTo = (ctx: IdentityContext): void => {
      if (ctx === identities.default) return;
      const detach = attach(ctx);
      ctx.scope.add(detach);
      engineScope.add(detach);
    };
    for (const ctx of identities.live()) attachTo(ctx);
    engineScope.add(identities.onCreated(attachTo));
  };
  /** The open sessions served as `ctx`. */
  const openEntriesOf = (ctx: IdentityContext): { ref: PrRef; entry: SessionEntry }[] =>
    sessions.openRefs().flatMap((ref) => {
      const entry = sessions.peekEntry(ref);
      return entry && ctxOf(entry.session) === ctx ? [{ ref, entry }] : [];
    });
  /**
   * Other contexts' open sessions. A per-session store the default's account change resets
   * is replaced outright, as it always was (sessions no longer open included), keeping what
   * these hold.
   */
  const openSessionsBesides = (ctx: IdentityContext): GitHubSession[] =>
    sessions.openRefs().flatMap((ref) => {
      const entry = sessions.peekEntry(ref);
      return entry && ctxOf(entry.session) !== ctx ? [entry.session] : [];
    });
  /** The scope deps a session's since/commit scopes resolve with: its identity's. */
  const scopeDepsOf = (session: GitHubSession): ScopeDeps => servedAs(session).scopeDeps;
  /** The scope deps a read of a GitHub change's `session` resolves with: its identity's. */
  const changeScopeDeps = (session: Session): ScopeDeps | undefined =>
    review.isGitHubSession(session) ? scopeDepsOf(session) : undefined;
  /** What a context supplies to a session bound to it. */
  const boundDepsOf = (ctx: IdentityContext): BoundDeps => {
    const { dispatch: ctxDispatch, scopeDeps: ctxScopeDeps } = perIdentity(ctx);
    return {
      account: ctx.account,
      github: ctx.github,
      viewedSync: ctxDispatch.viewedSync,
      baseChangeDeps: ctxDispatch.baseChangeDeps,
      scopeDeps: ctxScopeDeps,
      youLogins,
      logPrefix: () => logPrefix(host),
      canMigrateLocalDrafts: (ref) => bindings.confirmedForWrites(ref),
      currentHeadOid: (ref) => poller.currentHeadOid(ref),
      capabilities: hostCapabilities(),
    };
  };
  const mergesInFlight = dispatch.mergesInFlight;
  const { sharedReviews } = dispatch;
  /** A PR's viewer review goes from every identity's cache. */
  const forgetViewerReviews = (ref: PrRef): void => {
    for (const ctx of identities.live())
      perIdentity(ctx).dispatch.viewerReviews.delete(legacyKey(ref));
  };
  /** The shared part goes to the one shared cache; the viewer part to the session identity's. */
  const rememberReview = (session: GitHubSession, ref: PrRef, payload: ReviewPayload): void => {
    const { dispatch: reviews } = servedAs(session);
    const { shared, viewer } = splitReviewPayload(payload);
    reviews.sharedReviews.put(legacyKey(ref), { kind: "ok", value: shared });
    reviews.viewerReviews.put(legacyKey(ref), { kind: "ok", value: viewer });
  };
  const requireOnline = (): void => {
    if (!connectivity.isOnline()) throw new OfflineError();
  };
  const getReviewPayload = (s: GitHubSession, reconcile = false) => {
    const { ctx, dispatch: served } = servedAs(s);
    return reviewPayload(s, reconcile, {
      github: ctx.github,
      connectivity,
      reviews: served,
      pendingDiscards: served.pendingDiscards,
      mergeOutbox: false,
      signedIn: identities.signedIn,
      capabilities: hostCapabilities(),
    });
  };
  /** What a review answer that merges `entry`'s outbox says it includes of the queued writes. */
  const outboxStampOf = (entry: SessionEntry): Pick<ReviewPayload, "outboxStamp"> =>
    entry.outboxAck ? { outboxStamp: entry.outboxAck } : {};
  const getOfflineReviewPayload = (entry: SessionEntry): ReviewPayload => ({
    ...offlineReviewPayload(
      entry.session,
      identities.signedIn,
      hostCapabilities(),
      servedAs(entry.session).dispatch,
      entry.reviewPayload,
    ),
    ...outboxStampOf(entry),
  });
  const mergeReviewOutbox = (entry: SessionEntry, payload: ReviewPayload): ReviewPayload => {
    const state = (entry.session.account ?? account).state();
    return {
      ...outbox.mergeOutbox(
        payload,
        outboxFor(entry.session),
        state.kind === "signed-in" ? state.principal : null,
        identities.signedIn,
      ),
      ...outboxStampOf(entry),
    };
  };
  const hostStateDir = (session?: GitHubSession): string => outboxStoreFor(session ?? host);
  const annotationsCache =
    explicitAnnotationsCache ??
    createAnnotationsCache({ account, scope: engineScope, prName: labelOfKey });

  const repoProducerSessions = createCache<string, ProducerSession>(
    {
      name: "repoLineHistoryProducers",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 64,
    },
    { account, scope: engineScope, now },
    (dir) => dir,
  );
  const repoProducerSessionFor = (dir: string): ProducerSession => {
    const cached = repoProducerSessions.peek(dir)?.value;
    if (cached) return cached;
    const created: ProducerSession = {
      dir,
      pr: { commits: [] },
      owner: { scope: engineScope, account },
    };
    repoProducerSessions.put(dir, { kind: "ok", value: created });
    return created;
  };

  const useSessionCache = sessionCacheOption ?? storage !== undefined;
  let onBackgroundRebuild:
    | ((
        ref: PrRef,
        session: GitHubSession,
        stillCurrent: () => boolean,
        refillChecks?: boolean,
      ) => void)
    | undefined;
  // The cap-only post-clone sweep (design §3) only exists to wire up when a
  // janitor was actually handed in — `createOpenFn()` with no argument (the
  // default `defaultOpen` inside sessions.ts) is exactly today's behavior.
  const buildSession =
    explicitOpenFn ??
    createOpenFn({
      ...(storage ? { onCloneComplete: (dir: string) => storage.onCloneComplete(dir) } : {}),
      ...(deepen ? { deepen, historyPolicy: effectiveHistoryPolicy } : {}),
      ...(cloneRemoteUrl ? { cloneRemoteUrl } : {}),
      scope: engineScope,
      connectivity,
      capabilities: hostCapabilities(),
    });
  /** The registry as this host sees it: what serves GitHub's PRs asks only this. */
  const hostOwners = owners.forHost(host);
  const sessions = createSessionManager(
    // Every open and rebuild that reads GitHub (never a restore from memory or disk): a built
    // session is a fresh read as its identity, which clears its repo owner's SAML warning. A
    // commits-drain rebuild hands in the PR it has just paged (`pr`), so its note rests on that
    // fresh drain read. An open with no `bound` notes nothing; the poller's status read, which
    // goes as the PR's binding, clears the warning within one poll.
    async (ref, ledger, previous, options, bound) => {
      const ctx = bound ? identities.forAccount(bound.account) : undefined;
      const generation = ctx?.account.generation();
      const session = await buildSession(ref, ledger, previous, options, bound);
      if (ctx && generation !== undefined) noteServedRead(ctx, generation, ref, session);
      return session;
    },
    useSessionCache
      ? {
          load: (ref, ledger, acct) => {
            // Every open names its identity, so the restore is always handed its account.
            if (!acct) throw new Error(`a restore of ${legacyKey(ref)} must name its account`);
            return sessionCache.loadSession(ref, ledger, acct, {
              ...sessionCache.defaultSessionCacheDeps,
              owner: { scope: engineScope, account: acct },
              youLogins,
            });
          },
          save: (ref, s, ctx) =>
            sessionCache.saveSession(
              ref,
              s,
              undefined,
              s.account.host().host,
              { ...sessionCache.defaultSessionCacheDeps, account: s.account },
              { ...ctx, you: ctx.you ?? youLogins() },
            ),
          // Every identity serves one host: a removed identity's binding still deletes.
          delete: (ref) => sessionCache.deleteSession(ref, identities.default.account.host().host),
        }
      : undefined,
    hostOwners,
    // Every open and rebuild names its identity's deps (`boundDepsOf`), resolved once by
    // its caller; these are the parts every identity shares.
    () => ({
      connectivity,
      scope: engineScope,
      youLogins,
      capabilities: hostCapabilities(),
    }),
    (ref, session, stillCurrent, refillChecks) =>
      onBackgroundRebuild?.(ref, session, stillCurrent, refillChecks),
    // A session is installed only while its identity still serves the PR.
    {
      // Ownership by record: the context the PR's last resolution recorded, while it serves.
      stillBound: (ref, acct) => {
        const served = bindings.servedBy(ref);
        return served !== null && served.account === acct && identities.isLive(served);
      },
      onSuperseded: (ref, session) => {
        resetPrControllers(ref);
        const ctx = ctxOf(session);
        if (identities.isLive(ctx)) forgetViewerSlice(ctx, ref);
      },
      prName: labelOf,
    },
  );
  /** The GitHub PR `ref` on the served host (`githubChangeId`). */
  const githubId = (ref: PrRef): GitHubChangeId => githubChangeId(host, ref);
  /** How this host serves its PRs, as every ref, session payload and route gate reads it. */
  const described = (): ChangeDescription => describePr(hostCapabilities(), { several: several() });
  /** `id`'s ref as the server sends it, carrying how it is served (`described`). */
  const wire = (id: GitHubChangeId): WireRef => wireRef(id, described());
  /** `ref`'s checks answer: what its poller last observed, as `checksAnswer` offers it. */
  const checksOf = (session: Session, ref: PrRef): PrChecksPayload =>
    checksAnswer(session, poller.checks(ref), hostCapabilities());
  /** `wire`, or null for a GitHub PR no locator names (`wireRefOrNull`). */
  const wireOrNull = (id: GitHubChangeId): WireRef | null => wireRefOrNull(id, described());
  const refreshViewerStateForEntry = (ref: PrRef, entry: SessionEntry) => {
    const { ctx, dispatch: ctxDispatch, scopeDeps: ctxScopeDeps } = servedAs(entry.session);
    return refreshViewerState(ref, entry, {
      account: ctx.account,
      connectivity,
      github: ctx.github,
      baseChangeDeps: ctxDispatch.baseChangeDeps,
      scopeDeps: ctxScopeDeps,
      youLogins,
      capabilities: hostCapabilities(),
      prName: labelOf,
      disposerScope: engineScope,
      useSessionCache,
      sessions,
      getReviewPayload,
      onReviewAdopted: (session, payload) => rememberReview(session, ref, payload),
    });
  };
  /** Replays a freshly acquired PR's outbox (set with the replay machinery below). */
  let replayAcquired: ((ledger: Ledger, ref: PrRef) => void) | undefined;
  // A released PR drops its session here (spec §2.5 step 3): the next
  // request acquires it again. A local change's release is its own sessions'
  // (`createLocalSessions`): nothing of GitHub's.
  const stopOwnerReleases = hostOwners.onRelease((_ledger, ref) => {
    sessions.drop(ref);
    forgetViewerReviews(ref);
    // Another process may own the PR next: owed-Viewed records are read again on reacquiring.
    for (const ctx of identities.live())
      perIdentity(ctx).dispatch.viewedSync.released(legacyKey(ref));
    // Its session gone, a binding no window shows goes too, memory only (S4-05).
    bindings.evictIdle([ref]);
  });
  unlessMade.defer(stopOwnerReleases);
  // A local change's acquisition consults no GitHub session, outbox, replay or identity: its
  // provider recovered it, and its publications are named by its own sessions.
  const stopOwnerAcquires = hostOwners.onAcquire((ledger, ref) => {
    ledger.onPublish((stamp) => {
      eventBroker.publishReviewPublished(changeOnHost(ref), { stamp });
      const current = sessions.peek(ref);
      if (current) startCarryOver(ref, current);
    });
    try {
      // A fresh acquisition: no live process is posting this PR's outbox, so a `sending`
      // mark left here is a crashed process's.
      outbox.settleAbandonedSending(ledger.repo, ledger.number, hostStateDir());
    } catch (error) {
      console.error(`purr: clearing ${labelOf(ref)}'s outbox marks failed`, error);
    }
    replayAcquired?.(ledger, ref);
  });
  unlessMade.defer(stopOwnerAcquires);
  // Asked by storage at each plan and each deletion, so adding it here — before
  // `sessions.open` can run for the very first time, below — is enough for both
  // the routes and `src/launch.ts#launchWeb`'s later, deferred `storage.sweep()`.
  // The engine and its downloads are one user: a clone being downloaded into is in use too.
  const stopProtectingClones = storage?.addUser({
    host,
    protectedDirs: () =>
      new Set([
        ...(sessions.openDirs?.() ?? []),
        ...protectedCacheDirs(sessions, host),
        // A PR's session goes before its lock does, and the lock stays when letting go of it fails.
        ...hostOwners
          .releasing()
          .flatMap(({ owner, repo }) => Object.values(clonePlaces({ host, owner, repo }))),
        ...(deepen?.activeDirs() ?? []),
      ]),
    // The downloads run under this host's accounts, so only its clones are theirs to describe.
    cloneState: (dir, clone) =>
      clone.host === host ? deepen?.state(dir, `${clone.owner}/${clone.repo}`) : undefined,
  });
  unlessMade.defer(() => stopProtectingClones?.());

  // Design 2026-09-24 §5: a shallow clone's since baselines are provisional
  // until its history completes, then every open session on that clone
  // re-resolves and the client is told. `completedHistories` lets every later
  // request reconcile a session the notification missed (one still opening
  // when it fired) without asking git on every request.
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: clones whose history download completed
  const completedHistories = new Set<string>();
  const historyComplete = async (dir: string): Promise<boolean> =>
    completedHistories.has(dir) && !(await git.depthLimited(dir));
  const publishScopeChanged = ({
    owner,
    repo,
    number,
    ...event
  }: PurrEventPayloadMap["scope-baseline-changed"]): void =>
    eventBroker.publishScopeBaselineChanged(changeOnHost({ owner, repo, number }), event);
  /**
   * What every GitHub PR request needs before its handler reads it: the session
   * reconciled with its clone, then what every change's request needs
   * (`resolveRequestScopes`), resolved as the identity serving it.
   */
  const prepareScopes = async (
    change: ChangeRef,
    session: Session,
    url: URL,
    body: unknown,
    route: string,
  ): Promise<RequestScopes> => {
    // Read as the identity serving it, its shallow clone's baselines reconciled first.
    const served =
      change.kind === "github" && review.isGitHubSession(session) ? servedAs(session) : null;
    const scopeDeps = served?.scopeDeps;
    if (served && change.kind === "github" && review.isGitHubSession(session)) {
      try {
        if (await reconcileScopes(session, historyComplete, publishScopeChanged, scopeDeps))
          sessions.invalidateViews(change.ref);
      } catch (error) {
        if (error instanceof git.RepoMissingError) throw error;
        console.error(
          `purr: since baseline reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return await resolveRequestScopes(session, url, body, route, scopeDeps, served?.ctx.github);
  };
  const unsubscribeShallowRefresh = deepen?.onComplete((dir) => {
    completedHistories.add(dir);
    const refOf = new Map<GitHubSession, PrRef>();
    for (const ref of sessions.openRefs()) {
      const session = sessions.peek?.(ref);
      if (session) refOf.set(session, ref);
    }
    const onMoved = (session: GitHubSession): void => {
      const ref = refOf.get(session);
      if (ref) sessions.invalidateViews(ref);
    };
    void resolveShallowScopes(
      [...refOf.keys()],
      dir,
      publishScopeChanged,
      onMoved,
      scopeDepsOf,
    ).catch((error: unknown) => {
      console.error(
        `purr: since baseline refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  });
  unlessMade.defer(() => unsubscribeShallowRefresh?.());

  /** Per (PR, commit): the completed-run fingerprint last announced. Cleared on close. */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: fingerprints last announced, by PR and commit
  const lastCompletedFingerprints = new Map<string, string>();
  /** PRs whose per-commit rollup re-read is failing — the log fires once per streak, like the poller's. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: failure streaks already logged
  const rollupRefreshFailing = new Set<string>();
  sessions.onDrop((ref) => annotationsCache.forget(ref));
  /** PRs whose background review refresh is failing — the log fires once per streak, like the poller's. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: failure streaks already logged
  const reviewRefreshFailing = new Set<string>();
  let triggerBackgroundReviewRefresh: ((entry: SessionEntry, ref: PrRef) => void) | undefined;

  /** After purr publishes a review GitHub records (see `src/reviewPublisher.ts`). */
  const reviewPublished = createReviewPublisher({
    served: (ref) => sessions.peek?.(ref),
    reread: review.rereadLastReview,
    publish: (event) => eventBroker.publishLastReviewChanged(changeOnHost(event), event),
  });

  const seedFingerprints = (ref: PrRef, session: GitHubSession): void => {
    const headKey = fingerprintKey(ref, session.head);
    if (!lastCompletedFingerprints.has(headKey)) {
      lastCompletedFingerprints.set(
        headKey,
        computeCompletedRunsFingerprint(session.pr.checks.checks),
      );
    }
    if (session.commitChecks) {
      for (const [commitOid, items] of session.commitChecks.entries()) {
        const commitKey = fingerprintKey(ref, commitOid);
        if (!lastCompletedFingerprints.has(commitKey)) {
          lastCompletedFingerprints.set(
            commitKey,
            computeCompletedRunsFingerprint(computeChecksRollup(items ?? []).checks),
          );
        }
      }
    }
  };

  /** Sessions a carry-over was considered for: each session object is scanned once. */
  let carryOverSeen = new WeakSet<GitHubSession>();
  /** Per clone, the carry-over queued or running there: one at a time per clone. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: the carry-over running per clone
  const carryOverLanes = new Map<string, Promise<void>>();
  /** Per account, ref and head: the account generation a retryFetch was last started in. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: fetches already retried
  const fetchRetried = new Map<string, number>();

  /** An account change has its identity's sessions scanned again. */
  const resetCarryOver = (ctx: IdentityContext): void => {
    if (ctx === identities.default) {
      const kept = openSessionsBesides(ctx).filter((session) => carryOverSeen.has(session));
      carryOverSeen = new WeakSet<GitHubSession>(kept);
      return;
    }
    for (const { entry } of openEntriesOf(ctx)) carryOverSeen.delete(entry.session);
  };
  registerAccountScoped(account, engineScope, {
    name: "carry-over",
    reset(): void {
      resetCarryOver(identities.default);
    },
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, engineScope, {
      name: "carry-over",
      reset: () => resetCarryOver(ctx),
    }),
  );

  /** Whether `session` is still the one `ref` serves: a rebuild replaces it. */
  const isLiveSession = (ref: PrRef, session: GitHubSession): boolean =>
    sessions.peek ? sessions.peek(ref) === session : true;

  /** Plans and writes one carry-over, then tells the client (rebase carry-over spec §2). */
  const runCarryOver = async (
    ref: PrRef,
    session: GitHubSession,
    env: CarryOverEnv,
    gen: number,
  ): Promise<void> => {
    if (!session.dir || session.commitsPaging || !isLiveSession(ref, session)) return;
    // The PR is in use while its carry-over runs, so it is not released
    // for room meanwhile; one already being released is the next owner's.
    let end: () => void;
    try {
      end = session.ledger.admit();
    } catch (error) {
      if (error instanceof NotOwnerError) return;
      throw error;
    }
    try {
      await carryOverOn(ref, session, env, gen);
    } finally {
      end();
    }
  };

  const carryOverOn = async (
    ref: PrRef,
    session: GitHubSession,
    env: CarryOverEnv,
    gen: number,
  ): Promise<void> => {
    if (session.commitsPaging) return;
    const plan = await planCarryOver(session, env);
    if (plan === null || session.commitsPaging || !isLiveSession(ref, session)) return;
    const { account: ctxAccount } = ctxOf(session);
    const result = await applyCarryOver(session, plan, {
      stillCurrent: () => ctxAccount.generation() === gen,
    });
    if (!result.changed) return;
    pushImplicitViewed(session, ref, result.headChanges);
    eventBroker.publishReviewRecordsUpdated(changeOnHost(ref));
  };

  /**
   * Schedules a carry-over for a freshly built session holding stranded
   * records. Off the request path: it starts after the current request has
   * answered, with the records as they are, and waits for any carry-over
   * already running in the same clone.
   */
  const startCarryOver = (ref: PrRef, session: GitHubSession): void => {
    if (session.commitsPaging || carryOverSeen.has(session)) return;
    carryOverSeen.add(session);
    const dir = session.dir;
    if (!dir) return;
    const { account: ctxAccount } = ctxOf(session);
    const key = `${ctxAccount.key()}\u0000${legacyKey(ref)}\u0000${session.head}`;
    const online = connectivity.isOnline();
    const retryFetch = online && fetchRetried.get(key) !== ctxAccount.generation();
    if (retryFetch) {
      fetchRetried.set(key, ctxAccount.generation());
    }
    const gen = ctxAccount.generation();
    const lane = (carryOverLanes.get(dir) ?? Promise.resolve())
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        // Nothing stranded (the common case): no carry-over to plan.
        if ((await strandedRevisions(session)).length === 0) return;
        const env: CarryOverEnv = {
          online: connectivity.isOnline(),
          shallow: await git.isShallowRepository(dir),
          retryFetch,
        };
        await runCarryOver(ref, session, env, gen);
      })
      .catch((error: unknown) => {
        console.error(`purr: carrying review across the rewrite of ${labelOf(ref)} failed`, error);
      });
    carryOverLanes.set(dir, lane);
    void lane.finally(() => {
      if (carryOverLanes.get(dir) === lane) carryOverLanes.delete(dir);
    });
  };

  const publishIfChanged = (
    ref: PrRef,
    stillCurrent: () => boolean,
    commit: string,
    checks: CheckStatusPayload[],
    previous: string,
  ): void => {
    // A provider without check annotations has none to announce.
    if (!stillCurrent() || !hostCapabilities().ciAnnotations) return;
    const key = fingerprintKey(ref, commit);
    const fingerprint = computeCompletedRunsFingerprint(checks);
    if (fingerprint === (lastCompletedFingerprints.get(key) ?? previous)) {
      lastCompletedFingerprints.set(key, fingerprint);
      return;
    }
    lastCompletedFingerprints.set(key, fingerprint);
    eventBroker.publishCheckAnnotationsUpdated(changeOnHost(ref), {
      commit,
    });
  };

  const refillCommitChecks = async (
    ref: PrRef,
    session: GitHubSession,
    stillCurrent: () => boolean,
    force = false,
  ): Promise<void> => {
    const { account: ctxAccount, github: ctxGithub } = ctxOf(session);
    const gen = ctxAccount.generation();
    // Every other commit: its rollup was read when the session was built, so a
    // run still going then (a previous head's CI, right after a push) would
    // never be seen. Re-read — one call — only while such a run exists.
    const oldChecks = session.commitChecks;
    const currentChecks = review.validCommitChecks(session, ctxAccount.generation());
    if (
      !force &&
      (session.commitChecksPaging ||
        (currentChecks !== undefined && !hasPendingCheckRun(currentChecks)))
    ) {
      return;
    }
    try {
      const oldMap = currentChecks;
      const freshMap = await changeOperationsOf(
        session,
        ctxGithub,
        hostCapabilities(),
      ).commitChecks();
      if (!stillCurrent() || session.commitChecks !== oldChecks) {
        return;
      }
      session.commitChecks = freshMap;
      session.commitChecksGeneration = gen;
      session.commitChecksCursor = undefined;
      session.commitChecksPaging = undefined;
      sessions.invalidateViews(ref);
      for (const [commit, items] of freshMap) {
        publishIfChanged(
          ref,
          stillCurrent,
          commit,
          computeChecksRollup(items ?? []).checks,
          computeCompletedRunsFingerprint(computeChecksRollup(oldMap?.get(commit) ?? []).checks),
        );
      }
      rollupRefreshFailing.delete(legacyKey(ref));
    } catch (error) {
      if (!stillCurrent()) {
        return;
      }
      // Retried on the next tick. Logged once per failure streak: a
      // persistent error must not silently freeze per-commit annotations.
      if (!rollupRefreshFailing.has(legacyKey(ref))) {
        rollupRefreshFailing.add(legacyKey(ref));
        console.error(
          `purr: refreshing per-commit checks failed for ${labelOf(ref)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  const checksForCommit = (
    ref: PrRef,
    target: GitHubSession,
    commit: string,
    polledOverride?: Pick<PrChecksPayload, "checks" | "headOid">,
  ): CheckStatusPayload[] =>
    annotationRollupFor(commit, {
      polled: polledOverride ?? poller.checks(ref),
      isHead: commit === target.head,
      ownRollup: review.validCommitChecks(target, ctxOf(target).account.generation())?.get(commit),
      sessionHeadChecks: target.pr.checks.checks,
    });

  const fetchCommitAnnotations = (session: GitHubSession, commit: string) =>
    changeOperationsOf(session, ctxOf(session).github, hostCapabilities()).checkAnnotations(commit);
  onBackgroundRebuild = (ref, session, stillCurrent, refillChecks = true) => {
    if (refillChecks) void refillCommitChecks(ref, session, stillCurrent, true);
    const { ctx, dispatch: served, scopeDeps: servedScopeDeps } = servedAs(session);
    void (async () => {
      const installed = await review.refreshLastReviewAfterSwap(
        session,
        {
          github: ctx.github,
          connectivity,
          baseChangeDeps: served.baseChangeDeps,
          scopeDeps: servedScopeDeps,
          scope: engineScope,
          youLogins,
          capabilities: hostCapabilities(),
        },
        stillCurrent,
      );
      if (installed && stillCurrent())
        eventBroker.publishLastReviewChanged(changeOnHost(ref), {
          anchor: session.lastReview?.anchor ?? null,
        });
    })().catch((error: unknown) => console.error("purr: refreshing last review failed", error));
  };

  const prefetchHead = createHeadPrefetch({
    prName: labelOf,
    sessionFor: (ref) => sessions.peek(ref),
    generation: (session) => ctxOf(review.asGitHubSession(session)).account.generation(),
    fetch: async (session, head, stillCurrent) => {
      await git.fetchPullRequest(
        {
          number: session.pr.number,
          baseRefName: session.pr.baseBranch,
          headRefOid: head,
          ...(session.pr.baseTip === undefined ? {} : { baseTip: session.pr.baseTip }),
          commits: session.pr.commits,
          ...(session.pr.totalCommits === undefined
            ? {}
            : { totalCommits: session.pr.totalCommits }),
        },
        {
          dir: session.dir,
          managed: session.clone?.managed ?? false,
          account: ctxOf(review.asGitHubSession(session)).account,
          scope: engineScope,
          background: true,
          forceFetch: true,
          stillCurrent,
        },
      );
    },
  });

  /**
   * The default changed users: the PRs it served as its previous user move off it
   * (`migrateDefault`), each with its full per-PR reset (`leavePr`, its poller records
   * included), before any later reset of the change selects the default's PRs by record.
   * Registered before the poller's and the controllers' resets, so each of those reads
   * ownership after the move. (No PR is recorded before the first request resolves one, so
   * a change before the poller exists moves nothing.)
   */
  let defaultServing = servingOf(account);
  let defaultConfirmed = account.confirmed();
  let defaultSeveralStored = census().severalStored;
  registerAccountScoped(account, engineScope, {
    name: "default-migration",
    reset(generation): void {
      const wasServing = defaultServing;
      const wasConfirmed = defaultConfirmed;
      const wasSeveralStored = defaultSeveralStored;
      defaultServing = servingOf(account);
      defaultConfirmed = account.confirmed();
      defaultSeveralStored = census().severalStored;
      const published: string[] = [];
      migratingPublished = published;
      try {
        bindings.migrateDefault(wasServing, {
          // Replacing the sole unconfirmed identity ("Choose another" via token/device/gh,
          // spec §5/§13) rebinds open tabs in place and preserves `viewedSync.owedTo`.
          // Switching active default between two already-stored identities leaves open tabs
          // on their identity.
          unconfirmed: !wasConfirmed && !wasSeveralStored && account.state().kind === "signed-in",
        });
      } finally {
        migratingPublished = null;
      }
      defaultMigration = { generation, keys: published };
    },
  });
  const poller = createPoller({
    account,
    prName: labelOfKey,
    // Each PR's gates, budget and reads are its serving identity's (spec §5): another
    // identity's sign-out or spent budget never stops it.
    accountOf: (ref) => bindings.contextOf(ref).account,
    budgetOf: (ref) => bindings.contextOf(ref).github.budget,
    // The default's change resets only the records of the PRs it served at the change.
    ownedAtReset: () => ownedBy(identities.default),
    // A pinned account's change resets the records of the PRs that identity serves.
    ownedAtPinnedReset: (pinned) => ownedBy(identities.forAccount(pinned) ?? identities.default),
    connectivity,
    mergesInFlight,
    // One batch per serving account (the poller groups by `accountOf`), read as it.
    fetchIdentitiesDetailed: (refs, served) =>
      fencedAs((served && identities.forAccount(served)) || identities.default, (gh) =>
        gh.pullRequestIdentitiesDetailed(refs, hostCapabilities()),
      ),
    // purr's own merge of a PR, from every process's records (async-merge spec
    // §3.9): a running one holds the PR's MERGED transition; one that merged
    // recently with the same commit makes the transition the user's own.
    ownMergeState: (ref) => mergeService.ownMergeState(ref),
    // Status and queue reads go as the identity each PR is bound to.
    fetchStatus: async (ref) => {
      const session = sessions.peek(ref);
      const ctx = bindings.contextOf(ref);
      const generation = ctx.account.generation();
      const status = await readStatus(
        ctx,
        ref,
        session ? { expectedPrId: session.pr.id } : undefined,
      );
      noteServedRead(ctx, generation, ref, session);
      return status;
    },
    onPoll: async (ref, prev, next, stillCurrent) => {
      if (!stillCurrent()) return;
      prefetchHead(ref, next.headOid, stillCurrent);
      // The head, from the poller's own rollup.
      publishIfChanged(
        ref,
        stillCurrent,
        next.headOid,
        next.checks?.checks ?? [],
        prev.headOid === next.headOid
          ? computeCompletedRunsFingerprint(prev.checks?.checks ?? [])
          : "",
      );

      const session = sessions.peek(ref);
      if (session) {
        // What this poll reads for the session is stored only while its identity stays in the
        // generation it began in, and the session is still the one this poll began with.
        const { account: sessionAccount } = ctxOf(session);
        const sessionGeneration = sessionAccount.generation();
        const sessionStillCurrent = () =>
          stillCurrent() &&
          sessions.peek(ref) === session &&
          sessionAccount.generation() === sessionGeneration;
        await refillCommitChecks(ref, session, sessionStillCurrent);
        if (stillCurrent()) {
          await sessions.retryCommitsDrain(ref);
          await sessions.retryCommitChecksDrain(ref);
        }
        const polledOverride = next.checks
          ? { headOid: next.headOid, checks: next.checks }
          : undefined;
        await annotationsCache.retryFailed(ref, {
          stillCurrent: sessionStillCurrent,
          checksForCommit: (commit) => checksForCommit(ref, session, commit, polledOverride),
          fetcher: (commit) => fetchCommitAnnotations(session, commit),
          onSettled: (commit) =>
            eventBroker.publishCheckAnnotationsUpdated(changeOnHost(ref), {
              commit,
            }),
        });
      } else {
        annotationsCache.forget(ref);
      }
    },
    // The merge queue's state, for every watched PR in one batch per tick, and
    // whether each PR's effective target has a queue (async-merge spec §3.10).
    // One batch per identity, each keeping the input order: one identity's failed batch
    // leaves only its own PRs unread, and the read fails only when every batch does.
    fetchQueueStatus: async (refs, signal) => {
      const options = signal === undefined ? {} : { signal };
      const groups = new Map<IdentityContext, PrRef[]>();
      // The batch reads a PR's queue entry and its auto-merge: a provider with neither is not
      // asked.
      const capabilities = hostCapabilities();
      const asked = capabilities.mergeQueue || capabilities.autoMerge ? refs : [];
      for (const ref of asked) {
        const ctx = bindings.contextOf(ref);
        const group = groups.get(ctx);
        if (group) group.push(ref);
        else groups.set(ctx, [ref]);
      }
      const settled = await Promise.allSettled(
        [...groups].map(([ctx, group]) =>
          fencedAs(ctx, (gh) =>
            gh.mergeQueueStatusFor(group, { ...options, capabilities: hostCapabilities() }),
          ),
        ),
      );
      const read = new Map<string, QueueObservation>();
      for (const result of settled) {
        if (result.status === "fulfilled") {
          for (const [key, status] of result.value) read.set(key, status);
        }
      }
      const answers = new Map<string, QueueObservation>();
      for (const ref of asked) {
        const observed = read.get(legacyKey(ref));
        if (observed) answers.set(legacyKey(ref), observed);
      }
      const fulfilled = settled.some((result) => result.status === "fulfilled");
      if (!fulfilled && settled[0]?.status === "rejected") throw settled[0].reason;
      return answers;
    },
    // A provider without merge queues has none on any branch: nothing to ask.
    queueExists: async (ref, branch) => {
      const capabilities = hostCapabilities();
      return (
        capabilities.mergeQueue &&
        (await fencedAs(bindings.contextOf(ref), (gh) =>
          githubChangeOperations(
            gh,
            { repo: `${ref.owner}/${ref.repo}`, number: ref.number },
            capabilities,
          ).queueExists(branch),
        ))
      );
    },
    onDiff: async (ref, stillCurrent) => {
      if (!stillCurrent()) return;
      // `GET status` compares `updatedAt` with the session's baseline, so this
      // is exactly when its answer changes: tell viewers now rather than at
      // their next status poll.
      eventBroker.publishStatusChanged(changeOnHost(ref));
      const entry = sessions.peekEntry(ref);
      if (entry) {
        entry.reviewPayloadStale = true;
        entry.reviewStaleGen = (entry.reviewStaleGen ?? 0) + 1;
        eventBroker.publishReviewChanged(changeOnHost(ref));
        const session = sessions.peek(ref);
        if (session) {
          if (!stillCurrent()) return;
          await reviewPublished(ref, session);
        }
      }
    },
    onHotTick: async (ref, stillCurrent) => {
      if (!stillCurrent()) return;
      const entry = sessions.peekEntry(ref);
      if (!entry) return;
      const key = legacyKey(ref);
      if (reviewRefreshFailing.has(key)) {
        if (!stillCurrent()) return;
        triggerBackgroundReviewRefresh?.(entry, ref);
      }
      if (entry.viewerStale) {
        if (!stillCurrent()) return;
        triggerViewerRefresh(ref, entry, ctxOf(entry.session).account, (r, e) =>
          refreshViewerStateForEntry(r, e),
        );
      }
    },
  });
  unlessMade.defer(() => poller.stop());

  const mergeOpStore = createMergeOpStore(
    { stateDir: store.stateDir(), host: host },
    mergeOpStoreOptions,
  );
  /**
   * Who reads a merge's observations: its starter while its context is live and signed in
   * (none is built for it: no background keychain read), else the PR's binding. Read so
   * while the starter is still stored, a not-found only says the binding cannot see the
   * merge (`notByStarter`). A merge from an older build names no starter.
   */
  const mergeReaderOf = (
    observed: string,
    startedBy?: MergeStarter,
  ): { ctx: IdentityContext; notByStarter: boolean } => {
    const ctx = bindings.contextOf(refOfPrKey(observed));
    if (startedBy === undefined || startedBy.host !== host) {
      return { ctx, notByStarter: false };
    }
    const { userId } = startedBy;
    const starter = identities.liveFor({ userId });
    if (starter?.account.state().kind === "signed-in") return { ctx: starter, notByStarter: false };
    // Read by the starter's own context after all (e.g. unverified): its not-found counts.
    const stored = account.identities().some((i) => i.userId === userId);
    return { ctx, notByStarter: ctx !== starter && stored };
  };
  // Merge-operation records (async-merge spec §3.6): this process's reconciler
  // watches the ops of the PRs it shows and publishes through THIS server's broker.
  const mergeOps = createMergeOpReconciler({
    prName: labelOfKey,
    store: mergeOpStore,
    watched: () => poller.watched(),
    // An observation reads as the identity that started the merge while it is stored, else
    // as the PR's current binding; the records themselves are shared files, fenced on the
    // default.
    getResult: async (observed, target, uuid, timeoutMs, startedBy) => {
      const reader = mergeReaderOf(observed, startedBy);
      const response = await fencedAs(reader.ctx, (gh) =>
        githubChangeOperations(
          gh,
          { repo: target.repo, number: target.number, id: target.changeId },
          hostCapabilities(),
        ).mergeResult(uuid, { timeoutMs }),
      );
      return reader.notByStarter ? { ...response, notByStarter: true } : response;
    },
    refreshLayers: async (observed, nodeIds, timeoutMs, startedBy) => {
      const ref = refOfPrKey(observed);
      return await fencedAs(mergeReaderOf(observed, startedBy).ctx, (gh) =>
        githubChangeOperations(
          gh,
          { repo: `${ref.owner}/${ref.repo}`, number: ref.number },
          hostCapabilities(),
        ).mergeSetLayers(nodeIds, { timeoutMs }),
      );
    },
    publish: (view) => {
      eventBroker.broadcast("merge-operation", { ...view, host });
      // A settled own merge decides any MERGED transition the poller is holding. One of unknown
      // server decides nothing here: it may not have been this host's.
      if (
        view.origin === "ours" &&
        view.state !== "submitting" &&
        view.state !== "pending" &&
        !view.serverUnknown
      ) {
        poller.releaseMerged(
          refOfPrKey(view.prKey),
          view.opId,
          view.result?.mergeCommitOid ?? null,
        );
        browsePrs.clear?.();
      }
    },
    account,
    scope: engineScope,
    now,
    pollTickMs: defaultIntervalMs(),
  });

  /** The PR description as GitHub last told us, kept on the session and its disk copy. */
  const adoptDescription = async (
    session: GitHubSession,
    ref: PrRef,
    body: string,
    generation: number,
    expectedRevision?: number,
  ): Promise<{ epoch: number; revision: number }> => {
    const ledger = session.ledger;
    const { account: ctxAccount } = ctxOf(session);
    const stillOwned = (): boolean => {
      if (ctxAccount.generation() !== generation) return false;
      const live = sessions.peekEntry(ref);
      if (!live || ctxOf(live.session).account !== ctxAccount) return false;
      const current = ledger.session;
      if (ctxOf(review.asGitHubSession(current)).account !== ctxAccount) return false;
      if (live.session !== current) return false;
      return true;
    };
    for (;;) {
      if (!stillOwned()) throw new AccountChangedError("account changed");
      if (expectedRevision !== undefined && ledger.revision !== expectedRevision) {
        return { epoch: ledger.epoch, revision: expectedRevision };
      }
      const current = ledger.session;
      if (current.pr.body !== body) {
        const result = await ledger.publish({
          expectCurrent: current,
          ...(expectedRevision !== undefined ? { expectRevision: expectedRevision } : {}),
          stillCurrent: stillOwned,
          install: () => {
            current.pr = { ...current.pr, body };
          },
        });
        if (result.abandoned || !stillOwned()) throw new AccountChangedError("account changed");
        if (result.moved) {
          if (expectedRevision !== undefined)
            return { epoch: ledger.epoch, revision: expectedRevision };
          continue;
        }
      }
      const stamp = { epoch: ledger.epoch, revision: ledger.revision };
      if (useSessionCache) {
        const entry = sessions.peekEntry(ref);
        if (!stillOwned() || !entry) throw new AccountChangedError("account changed");
        sessionCache.saveSession(
          ref,
          review.asGitHubSession(current),
          undefined,
          ctxAccount.host().host,
          { ...sessionCache.defaultSessionCacheDeps, account: ctxAccount },
          cacheWriteContext(ctxAccount, Boolean(entry.viewerStale), youLogins()),
        );
      }
      return stamp;
    }
  };

  /**
   * Commits one status read as purr's own update. The read already carries
   * fresh checks/review/lifecycle/mergeability fields (see `PullRequestStatus`)
   * — piggybacking their recompute here means the header's chip/pill update
   * immediately after any of purr's own mutations (a merge included: this is
   * what flips the status chip to "merged" inside the own-mutation window,
   * with no self-toast), not just on the next 60s poll tick.
   * `pollObservationFrom` is the SAME mapping the poll loop uses, so the two
   * can never drift.
   */
  const commitAcknowledgeObservation = async (
    handle: ObservationHandle,
    status: PrStatus,
    options?: { applyIf?: () => boolean },
  ): Promise<void> => {
    if (options?.applyIf && !options.applyIf()) return;
    await poller.acknowledgeOwnUpdate(handle, status, options);
  };

  /**
   * Purr's own published-review mutations (a reply posted outside a pending
   * review, resolve/unresolve, a conversation comment, a submitted review)
   * bump the PR's `updatedAt` without moving `headRefOid`. Left alone, the
   * poller would see that bump on its next tick and flag it as upstream
   * drift — a "PR updated" badge on the user's own action. Refetching right
   * after and handing the real value to `acknowledgeOwnUpdate` consumes it
   * immediately; any head-move drift already detected survives untouched
   * (see `Poller.acknowledgeOwnUpdate`'s contract). Best-effort: a failed
   * refetch here just means the next background poll might show a false
   * badge for a beat — it must never fail the mutation's own response.
   */
  const acknowledgeOwnUpdate = async (
    ref: PrRef,
    options?: { applyIf?: () => boolean; ctx?: IdentityContext },
  ): Promise<void> => {
    const handle = poller.beginObservation(ref);
    try {
      const session = sessions.peek(ref);
      const ctx = options?.ctx ?? bindings.contextOf(ref);
      const expectedPrId = session && ctxOf(session) === ctx ? session.pr.id : undefined;
      // Fenced: a read its identity changed under is dropped, as the poller's own are.
      const status = await readStatus(ctx, ref, expectedPrId ? { expectedPrId } : undefined);
      await commitAcknowledgeObservation(handle, status, options);
    } catch {
      // best-effort; see the comment above.
    }
  };

  /**
   * `acknowledgeOwnUpdate`, but never longer than `mergeAckTimeoutMs`: a merge's
   * own refresh must not hold its request (or its record) behind a status read
   * that hangs — the poller catches up on its next tick (async-merge §3.6).
   *
   * When the timeout wins, the late status result is discarded (generation/token
   * owned by the helper) and never applied to the poller, so a later resolve
   * cannot rewind the poller or duplicate activity events.
   */
  let nextAckSeq = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: the latest bounded acknowledgement per PR
  const boundedAckTokens = new Map<string, string>();
  const acknowledgeOwnUpdateBounded = async (ref: PrRef): Promise<void> => {
    const key = legacyKey(ref);
    const ackAccount = bindings.contextOf(ref).account;
    const tag = `${ackAccount.key()}:${ackAccount.generation()}`;
    const token = `${tag}:${++nextAckSeq}`;
    boundedAckTokens.set(key, token);
    let timedOut = false;
    const timeout = realDelay(mergeAckTimeoutMs).then(() => {
      timedOut = true;
    });
    const applyIf = (): boolean => !timedOut && boundedAckTokens.get(key) === token;
    await Promise.race([acknowledgeOwnUpdate(ref, { applyIf }), timeout]);
  };

  /**
   * Waits for the new head to land after an update-branch mutation, bounded by
   * `mergeAckTimeoutMs` (design §3). Reads PR status about once a second until
   * `headRefOid !== fromOid`, then commits the observation through the same
   * path `acknowledgeOwnUpdate` uses.
   * Reports whether the head moved (returns the new oid or null).
   */
  const acknowledgeHeadMove = async (ref: PrRef, fromOid: string): Promise<string | null> => {
    const handle = poller.beginObservation(ref);
    try {
      const session = sessions.peek(ref);
      const readsAs = bindings.contextOf(ref);
      const prOpts = session ? { expectedPrId: session.pr.id } : undefined;
      const timeoutDeadline = now() + mergeAckTimeoutMs;
      let lastStatus: PrStatus | null = null;
      while (true) {
        lastStatus = await readStatus(readsAs, ref, prOpts);
        if (lastStatus.headOid !== fromOid) break;
        if (now() >= timeoutDeadline) break;
        await sleep(1000);
      }
      if (lastStatus !== null) {
        await commitAcknowledgeObservation(handle, lastStatus);
      }
      return lastStatus !== null && lastStatus.headOid !== fromOid ? lastStatus.headOid : null;
    } catch {
      return null;
    }
  };

  /**
   * Runs `mutate` — purr's own `gh` mutation, ending with its
   * `acknowledgeOwnUpdate` refetch — with the own-mutation-in-flight flag up
   * for the mutation's WHOLE span, not just the refetch afterward. Raising
   * the flag only inside `acknowledgeOwnUpdate` (as this used to) left a gap
   * from the moment the mutating `gh` process is spawned to the moment it
   * resolves: a scheduled poll tick that observed the change GitHub had
   * already applied, before our own process's response even came back
   * locally, would diff it as upstream drift — and since only `activity`
   * events are excluded from the active-PR toast, the user got toasted for
   * their own action. Every mutation route wraps its `gh` call plus its
   * `acknowledgeOwnUpdate` in this. `finally` releases the flag even when
   * `mutate` throws (an offline fallback, a real gh error) — see
   * `Poller.beginOwnMutation`'s own doc for generic-drift suppression and reconciliation.
   */
  const withOwnMutation = async <T>(ref: PrRef, mutate: () => Promise<T>): Promise<T> => {
    poller.beginOwnMutation(ref);
    try {
      return await mutate();
    } finally {
      poller.endOwnMutation(ref);
    }
  };

  /** After a reviewer write: its lease is checked against the session it was admitted for. */
  const checksWriteStamp = (ref: PrRef, session: GitHubSession, lease: Lease) => {
    requireCurrent({ session }, lease);
    const handle = poller.beginObservation(ref);
    return { epoch: handle.epoch, revision: handle.seq };
  };

  mergeService = createMergeService({
    requireLiveWriter: (writer) => {
      const ctx = identities.forAccount(writer.account);
      if (!ctx || !identities.isLive(ctx)) throw new AccountChangedError();
    },
    host,
    poller,
    sessions,
    mergeOpStore,
    mergeOps,
    isOnline: () => connectivity.isOnline(),
    requireOnline,
    withOwnMutation,
    checksOf,
    acknowledgeOwnUpdate,
    acknowledgeOwnUpdateBounded,
    acknowledgeHeadMove,
    now,
    sleep,
    mergeDisabled,
    capabilities: hostCapabilities(),
    mergesInFlight,
  });

  /**
   * Fires the implicit Viewed push for `changes` off the request path — never
   * awaited by a route handler, so a `gh` GraphQL round-trip never delays a
   * reviewed-toggle response. Batches ride viewedSync's per-PR debounce, and
   * each batch verifies GitHub's current head against the session's before
   * dispatch (poller-fresh when possible — no extra `gh` call): verdicts
   * computed against a session head the PR has since moved past are dropped,
   * not pushed (see the stale-head guard in viewedSync.ts).
   * `queueViewedChanges` never rejects (push failures are tracked for the
   * next call's retry), but the promise is still caught defensively rather
   * than left floating.
   */
  /** Where a session's Viewed flags are pushed: its pull request, under the host's column. */
  const viewedTargetOf = (session: GitHubSession): ViewedTarget => ({
    change: githubChangeOf(session),
    capabilities: hostCapabilities(),
  });

  const pushImplicitViewed = (
    session: GitHubSession,
    ref: PrRef,
    changes: ViewedChange[],
    skipIfAlreadyPushed?: boolean,
  ): void => {
    if (changes.length === 0 || !hostCapabilities().reviewedFiles) return;
    servedAs(session)
      .dispatch.viewedSync.queueViewedChanges(legacyKey(ref), viewedTargetOf(session), changes, {
        // Admitted on the PR's ledger until pushed or owed on disk: the owed-sync record is
        // written only while this process owns the PR.
        admit: () => session.ledger.admit(),
        sessionHeadOid: session.pr.head,
        fetchHeadOid: () => poller.currentHeadOid(ref),
        ...(skipIfAlreadyPushed ? { skipIfAlreadyPushed } : {}),
      })
      .catch(() => {});
  };

  // Per-login 10-minute cache — a hovercard hover fires this fetch on
  // intent-delay, and the same author's card can be re-opened many times in
  // one review session.
  const userProfile = createUserProfileProvider({
    fetch: unadmittedRootGithub.getUserProfile,
    account,
    scope: engineScope,
  });
  /** The tokens of the asset URLs minted for PRs (`POST …/asset-urls`), this process's own. */
  const assetTokens = createAssetTokens();
  /** Each identity context's camo resolver (`camo.ts`), cached in its scope, built on first use. */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each identity context's camo resolver, built on its first published image
  const camoResolvers = new WeakMap<IdentityContext, CamoResolver>();
  const camoResolverOf = (context: IdentityContext): CamoResolver => {
    const known = camoResolvers.get(context);
    if (known) return known;
    const made = createCamoResolver({
      // One lease per resolution: every render asks as the account it was pinned to.
      session: async () => {
        const lease = await context.account.lease();
        const pinned = context.github.withLease(lease);
        return {
          render: pinned.renderMarkdownHtml,
          current: () => context.account.isCurrent(lease),
        };
      },
      account: context.account,
      scope: context.scope,
      host: () => context.account.host().host,
    });
    camoResolvers.set(context, made);
    return made;
  };
  /**
   * Each identity context's own profile reads, for a PR's scoped hovercard: read with that
   * context's account, cached in its scope (the same 10-minute cache per login), for the user
   * it serves: once the default serves another user, its reads start a new cache.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each identity context's profile provider and the user it reads as, built on its first scoped read
  const contextProfiles = new WeakMap<
    IdentityContext,
    { user: string | null; read: ReturnType<typeof createUserProfileProvider> }
  >();
  const profileReadAs = (ctx: IdentityContext): ReturnType<typeof createUserProfileProvider> => {
    const user = identities.servedNow(ctx);
    const kept = contextProfiles.get(ctx);
    if (kept?.user === user) return kept.read;
    const read = createUserProfileProvider({
      fetch: ctx.github.getUserProfile,
      account: ctx.account,
      scope: ctx.scope,
    });
    contextProfiles.set(ctx, { user, read });
    return read;
  };

  // The authenticated login, resolved at most once per process: a list learns it (`browse`), and
  // the refusal of a review of one's own pull request is checked against it. Cached only on a
  // NON-null answer — an unauthenticated/offline `null` is not memoized, so re-authenticating (or
  // reconnecting) mid-run is noticed by the next browse request rather than wedged until a restart.
  const VIEWER_LOGIN_BACKOFF_MS = 60_000;
  const viewerLoginCache = createCache<string, string | null>(
    {
      name: "viewerLogin",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: VIEWER_LOGIN_BACKOFF_MS,
      maxEntries: 1,
    },
    { account, scope: engineScope, now },
    () => "viewer",
  );

  const viewerLogin = async (): Promise<string | null> => {
    const ans = await viewerLoginCache.get("viewer", async () => {
      const curState = account.state();
      if (curState.kind !== "signed-in") {
        return { kind: "account", value: null };
      }
      const login = await unadmittedRootGithub.getViewerLogin();
      if (account.state().kind !== "signed-in") {
        return { kind: "account", value: null };
      }
      if (login === null) {
        const budgetResetAt = unadmittedRootGithub.budget.snapshot("graphql").resetAt;
        const resetAtMs = budgetResetAt === null ? NaN : Date.parse(budgetResetAt);
        const retryAt = Number.isNaN(resetAtMs) ? Date.now() + VIEWER_LOGIN_BACKOFF_MS : resetAtMs;
        return { kind: "failure", value: null, retryAt };
      }
      return { kind: "ok", value: login };
    });
    return ans.value;
  };
  // Deliberately LAZY — resolved only when a request that actually needs it calls
  // `viewerLogin()`, never kicked off here at construction time. An eager `void viewerLogin()`
  // used to fire one unsolicited `gh` spawn per server start, racing every
  // OTHER test's fixture against a call its own FIFO response queue never accounted for
  // (`makeQueueNext`-style helpers pad based on calls made SO FAR; a
  // background call landing at an arbitrary later moment steals a slot
  // meant for something else, corrupting whatever gets parsed from the
  // mismatched response — this is how a PR session's OWN `number` field
  // came back `undefined` in session-building route tests that never touch
  // the viewer at all).

  /**
   * Recents ride a 30s single-flight cache: typing must not re-run gh. The lists of what was
   * opened before share THIS provider rather than calling `recentPrs` again — the finder opens
   * by asking for them and for a search at once, so an uncached read doubled every open's
   * `gh repo view` + `gh pr list`.
   */
  const cachedRecents = createRecentsProvider(
    () => recentPrs(unadmittedRootGithub, hostCapabilities()),
    {
      account,
      scope: engineScope,
      sessions: () => store.listSessions(unadmittedRootGithub.account.host().host),
      // Of several servers nothing says yet which one the folder's repository is on.
      hasFolder: () => !several(),
      budget: unadmittedRootGithub.budget,
    },
  );

  const searchPrs = createPrSearcher({
    github: unadmittedRootGithub,
    account,
    scope: engineScope,
    recents: cachedRecents,
    // The `yours` tier's cache key gains this so a `gh auth switch` mid-run
    // cannot serve one account's open PRs to another (search.ts's own doc).
    viewerKey: () => {
      const s = account.state();
      // While unverified, we do not know the verified principal yet; fall back to "@me"
      // so searches in the unverified window never query or cache under a stale identity.
      if (s.kind === "signed-in") return s.principal.login;
      return "@me";
    },
    // ONE GraphQL call per remote tier, in the 5000/hr GraphQL bucket rather
    // than the 30/min REST search bucket the 403 came from. Failures are NOT
    // swallowed here: the searcher classifies them (rate limit vs offline vs
    // error) to decide whether anything may retry.
    remote: async (request) => {
      const { rows, total } = await unadmittedRootGithub.searchPrs(
        { ...request, selection: "finder" },
        hostCapabilities(),
      );
      return { prs: rows, total };
    },
    budget: unadmittedRootGithub.budget,
    connectivity,
    isOnline: connectivity.isOnline,
  });

  // The dashboard's own fetcher — same `github.searchPrs`, same budget, but
  // no local tiers and no per-keystroke coalescing (every fetch here is a
  // deliberate click, never a typed character). See src/browse.ts.
  const browsePrs = createPrBrowser({
    github: unadmittedRootGithub,
    account,
    scope: engineScope,
    remote: (request) => unadmittedRootGithub.searchPrs(request, hostCapabilities()),
    budget: unadmittedRootGithub.budget,
  });

  /**
   * Each identity's own dashboard fetcher for the merged list: the default's is `browsePrs`;
   * a pinned one's is built over its own client, budget, account and scope (spec §11: each
   * identity's reads go through its own budget gate and caches).
   */
  const browserOf = createWeakOwnerMemo((ctx: IdentityContext): PrBrowser =>
    ctx.kind === "default"
      ? browsePrs
      : createPrBrowser({
          github: ctx.github,
          account: ctx.account,
          scope: ctx.scope,
          remote: (request) => ctx.github.searchPrs(request, hostCapabilities()),
          budget: ctx.github.budget,
        }),
  );

  /** The browse list across every live identity, while two or more can act (src/browseMerged.ts). */
  const mergedBrowse = createMergedBrowser({
    stored: () => account.identities(),
    candidates: () => actingCandidates(identities),
    liveFor: (userId) => identities.liveFor({ userId }),
    loaded: (ctx) => identities.loaded(ctx),
    isFollowing: (userId) => identities.isFollowing(userId),
    readingAs: (ctx) => identities.readingAs(ctx),
    stands: (reading) => identities.stands(reading),
    browserOf,
    identityKeyOf: (userId) => identityKey(host, userId),
  });

  /** A list's request here, the accounts it is of by their user ids. */
  type ListRequest = PrBrowseRequest & { identities?: readonly string[] };

  /**
   * The list as each account stored here reads it, every one named in `sources`, also when only
   * one can act and it is not the default. Involvement filters merge every live acting identity's
   * list; `filter === "all"` stays at 1 GitHub search by picking one serving candidate (the one
   * asked for, remembered choice, stored reach, or default) and reading as that one alone. A
   * further page of it is read as the one its cursor names, whatever would be picked now.
   */
  const browseAsEach = async (
    { identities: asked, ...request }: ListRequest,
    grace: Grace,
  ): Promise<ReadPart<MergedBrowseOutcome | null>> => {
    const { stored, acting } = census();
    const asksNobody = asked?.length === 0;
    if (acting.length === 0 && request.after === undefined && !asksNobody) {
      // Nobody can act: the default's own (signed-out) answer, every identity listed.
      const read = await browseAsOnly(request, grace);
      const sources = stored.flatMap(({ userId }): BrowseSource[] => {
        const key = identityKey(host, userId);
        return key === undefined ? [] : [{ identityKey: key, status: "signed-out" }];
      });
      return () => {
        const answer = read();
        if (answer === null) return null;
        const { rows, total, remote, stamps } = answer;
        return { rows, total, remote, sources, stamps };
      };
    }
    if (request.filter !== "all")
      return await mergedBrowse({ ...request, identities: asked, grace });
    const { after } = request;
    const isFurther = after !== undefined && !request.q?.trim() && !asksNobody;
    // The one the filter names is no pick: another filter's cursor goes no further.
    const isNamed = asked?.length === 1 && acting.some(({ userId }) => userId === asked[0]);
    if (isFurther && !isNamed) {
      const canAct = (userId: string): boolean => acting.some((one) => one.userId === userId);
      return await mergedBrowse({
        ...request,
        identities: Object.keys(actingPlaces(after, stored.length, canAct)),
        singleIdentityMode: true,
        grace,
      });
    }
    const chosen = asksNobody
      ? null
      : pickAllBrowseIdentity({
          candidates: acting,
          requestedIdentities: asked,
          target: extractBrowseTarget(request.scope, request.q),
          liveFor: (userId) => identities.liveFor({ userId }),
          loaded: (ctx) => identities.loaded(ctx),
          choices: identityChoices,
          reach: identityReach,
          defaultUserId: identities.default.account.storedUserId(),
          now,
        });
    return await mergedBrowse({
      ...request,
      identities: chosen === null ? asked : [chosen],
      singleIdentityMode: true,
      grace,
    });
  };

  /**
   * Once the default account has followed another purr's change, if there was one, so that what is
   * read as it next is read once. False when it could not by the end of `grace`, or as long after as
   * a late account is waited for: a keychain prompt may be up, and no other account may answer.
   */
  const hasFollowed = async (grace?: Grace): Promise<boolean> => {
    const following = identities.follow();
    if (following === null) return true;
    const own = createGrace(BROWSE_FANOUT_GRACE_MS);
    own.answered();
    await Promise.race([following, own.over, ...(grace === undefined ? [] : [grace.over])]);
    return !account.behind();
  };
  /** Whether the default account is signed out, and not on its way to another sign-in. */
  const isSignedOut = (): boolean => account.state().kind === "signed-out" && !account.behind();

  /** What a part read as `reading` says of whom it is of. */
  const stampOf = ({ userId, revision }: AccountReading): AnswerStamp => {
    const key = userId === null ? undefined : identityKey(host, userId);
    return { host, identityKey: key ?? null, revision };
  };

  /**
   * The list as the default account reads it alone, which nothing in it names. Its cursor does, by
   * the account's revision while its user isn't known: another account signed in since never goes
   * on from it. A Load more that fails keeps its place. Null for a first page whose account has
   * changed since it was asked for; a further page then has nothing to go on from.
   */
  const browseAsOnly = async (
    { after, ...request }: PrBrowseRequest,
    grace: Grace,
  ): Promise<ReadPart<Omit<MergedBrowseOutcome, "totalExact" | "sources"> | null>> => {
    const isFurther = after !== undefined && !request.q?.trim();
    const outdated = (): null => {
      if (isFurther) throw new ListChangedError();
      return null;
    };
    if (!(await hasFollowed(grace))) return outdated;
    const state = account.state();
    // Before the request is sent, as the merged list takes its own.
    const reading = identities.readingAs(identities.default);
    const { userId, revision } = reading;
    const name = userId ?? revision;
    const place = isFurther
      ? actingPlaces(after, 1, (named) => named === name && state.kind !== "signed-out")[name]
      : undefined;
    const read = browsePrs(place === undefined ? request : { ...request, after: place }).then(
      (outcome) => {
        if (outcome.remote.status === "ok") grace.answered();
        return outcome;
      },
    );
    // Only another server's account can have ended the wait before this one answered. That nobody
    // is signed in is known by then: what takes long is looking whether somebody is after all.
    const late: PrBrowseOutcome = {
      rows: [],
      total: 0,
      remote: state.kind === "signed-out" ? signedOutRemote() : { status: "superseded" },
    };
    let outcome: PrBrowseOutcome;
    try {
      outcome = await (place === undefined
        ? Promise.race([read, grace.over.then(() => late)])
        : read);
    } catch (error) {
      // A search still waiting for its turn is dropped with its account.
      if (identities.stands(reading)) throw error;
      return outdated;
    }
    const { rows, total, cursor, remote } = outcome;
    const next = remote.status === "ok" ? cursor : place;
    return () => {
      // Nobody read it where nobody is signed in.
      if (remote.code === "signed-out" && !isFurther && isSignedOut()) {
        return { rows: [], total: 0, remote, stamps: [] };
      }
      if (!identities.stands(reading)) return outdated();
      return {
        rows,
        total,
        remote,
        ...(next === undefined ? {} : { cursor: encodeBrowseCursor({ [name]: next }) }),
        stamps: [stampOf(reading)],
      };
    };
  };

  /** One page of this host's pull requests, for a list over every host (`HostAnswers.browse`). */
  const browse: HostAnswers["browse"] = async (request, { grace, after, tagged }) => {
    identities.followAll();
    const { identities: keys, background, ...asked } = request;
    const { stored, severalStored } = census();
    const named = severalStored || (tagged && stored.length > 0);
    const page = { ...asked, ...(after === undefined ? {} : { after }) };
    if (keys?.length === 0) {
      // Every account is another host's: nothing is asked, not even who the viewer is.
      const read = named ? await browseAsEach({ ...page, identities: [] }, grace) : null;
      return () => ({ rows: [], total: 0, sources: read?.()?.sources ?? [], stamps: [] });
    }
    const userIds = keys && userIdsOfKeys(keys, host);
    const read = named
      ? await browseAsEach({ ...page, background, identities: userIds }, grace)
      : // The budget floor is a rule of several accounts; the only one reads all the same.
        await browseAsOnly(page, grace);
    // Who the viewer is, is learned with the list, and is part of what is waited for.
    await (after === undefined ? Promise.race([viewerLogin(), grace.over]) : viewerLogin());
    return () => {
      const answer = read();
      if (answer === null) return null;
      const { stamps, ...list } = { sources: [], ...answer };
      return {
        ...browseWithKeys(host, list, { several: several() }),
        stamps: stamps.map((stamp) => ({ ...stamp, host })),
      };
    };
  };

  /**
   * What the default account finds, for the finder over every host (`HostAnswers.search`). It is
   * stamped also where nobody is signed in: saved sessions are listed there too.
   */
  const search: HostAnswers["search"] = async (query, scope, { grace, signal }) => {
    if (!(await hasFollowed(grace))) return () => null;
    const signedOut = account.state().kind === "signed-out";
    const reading = identities.readingAs(identities.default);
    const read = searchPrs({ query, scope, signal }).then(({ prs, remote }) => {
      if (!DEGRADED_REMOTE_STATUSES.has(remote.status) && remote.status !== "superseded") {
        grace.answered();
      }
      const found = {
        prs: githubWireRefs(host, prs, { several: several() }),
        remote,
        stamps: [stampOf(reading)],
      };
      return () => (identities.stands(reading) ? found : null);
    });
    const answered = read.catch((error: unknown) => {
      // As in the inbox: dropped with its account.
      if (identities.stands(reading)) throw error;
      return () => null;
    });
    // As in the inbox: that nobody is signed in is known by the time another host's wait is over.
    const late = {
      prs: [],
      remote: signedOut
        ? signedOutRemote()
        : ({ status: "loading", retryAfterMs: LATE_RETRY_MS } as const),
      stamps: [],
    };
    return await Promise.race([answered, grace.over.then(() => () => late)]);
  };

  /** The host's pull requests opened before (`HostAnswers.recents`), stamped as `search` is. */
  const recents: HostAnswers["recents"] = async () => {
    if (!(await hasFollowed())) return () => null;
    const reading = identities.readingAs(identities.default);
    const names = { several: several() };
    const { cwd, saved } = await cachedRecents.split();
    const opened = {
      cwd: githubWireRefs(host, cwd, names),
      saved: saved.flatMap(({ pr, lastInteractionAt }) =>
        githubWireRefs(host, [pr], names).map((wired) => ({ pr: wired, lastInteractionAt })),
      ),
      stamps: [stampOf(reading)],
    };
    return () => (identities.stands(reading) ? opened : null);
  };

  /** Whom each PR is read as: the account its tab is served by (`HostAnswers.readAs`). */
  const readAs: HostAnswers["readAs"] = (asked) => {
    if (asked.length > 0) identities.followAll();
    const byContext = new Map<IdentityContext, { reading: AccountReading; locators: string[] }>();
    for (const { locator, ref } of asked) {
      const ctx = bindings.contextOf(ref);
      const known = byContext.get(ctx) ?? { reading: identities.readingAs(ctx), locators: [] };
      byContext.set(ctx, known);
      known.locators.push(locator);
    }
    return () => {
      const as: Record<string, string> = {};
      const stamps: AnswerStamp[] = [];
      const moved = new Set<string>();
      for (const { reading, locators } of byContext.values()) {
        if (!identities.stands(reading)) {
          for (const locator of locators) moved.add(locator);
          continue;
        }
        const stamp = stampOf(reading);
        stamps.push(stamp);
        if (stamp.identityKey === null) continue;
        for (const locator of locators) as[locator] = stamp.identityKey;
      }
      return { as, stamps, moved };
    };
  };

  // The tab strip's boot batch (`POST /api/lists/identity`): ONE gh call for every
  // open tab, one budget reservation whatever N is, with the saved review-state
  // titles as the offline floor. See src/prIdentity.ts.
  const prIdentities = createPrIdentityProvider({
    poller,
    saved: (ref) => store.savedIdentity(`${ref.owner}/${ref.repo}`, ref.number, host),
    skips: poller.skips,
  });

  // Per-(PR,query) 5-minute cache: the @-autocomplete popup fires on every
  // typed fragment, and gh's mentionableUsers round-trip is too slow to pay
  // per keystroke.
  const mentionable = createMentionableProvider<GitHubSession>({
    key: (session) => legacyKeyAsGivenOfSlug(session.repo, session.pr.number),
    participants: (s) => mentionParticipants(s, getReviewPayload),
    remote: (session, query) =>
      changeOperationsOf(session, ctxOf(session).github, hostCapabilities()).mentionable(query),
    // Well-known GitHub Apps (`@copilot`, `@claude`, `@dependabot`…) — always
    // offered, since neither `mentionParticipants` (only sees bots that have
    // ALREADY acted on this PR) nor `listMentionableUsers` (GitHub's own
    // `mentionableUsers` connection resolves `User` nodes only, never `Bot`)
    // can ever surface one that hasn't. See `src/wellKnownBots.ts`.
    alwaysAvailable: () => loadWellKnownBots(hostProfile.web),
    account,
    accountOf: (session) => ctxOf(session).account,
    scope: engineScope,
  });
  /** What an artifact route reads a GitHub PR through: its operations and the account serving it. */
  const artifactReadOf = (
    change: Pick<RouteChange, "id" | "session">,
    commit: string,
  ): ArtifactRead => {
    const { session } = change;
    if (!review.isGitHubSession(session) || change.id.kind !== "github") {
      throw new Error("a local change on GitHub's host");
    }
    const served = ctxOf(session);
    return {
      ops: changeOperationsOf(session, served.github, hostCapabilities()),
      account: served.account,
      ctx: relationContext(session, commit, poller.upstreamHead(change.id.ref)),
    };
  };
  const { answerArtifactFrame, frameTokens, repoRead, rememberSessionShapes, serveRepoRead } =
    services;
  // Per-PR state and the per-PR reset, defined before the first open: the bindings' `leave`
  // hook and the session manager's `onSuperseded` (created earlier) call into these.
  /**
   * Serializes, per PR, everything that looks up and may CREATE the viewer's
   * pending review, so two concurrent writers never both see "none" and race
   * to create one (GitHub 422s the loser). Only `getOrCreatePendingReview`
   * takes it.
   */
  interface ParkedLockWaiter {
    reject: (err: unknown) => void;
  }
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: writes parked behind a pending-review lock
  const pendingReviewWaiters = new Map<string, Set<ParkedLockWaiter>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: pending-review locks held
  const pendingReviewLocks = new Map<string, Promise<unknown>>();
  /** Per account (`Account.key()`): bumped by its reset, so a write parked across it is refused. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: lock epochs, by account
  const reviewLockEpochs = new Map<string, number>();

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: review refreshes in flight
  const inFlightReviewRefreshes = new Map<string, Promise<void>>();

  /**
   * A PR's full per-PR controller reset: parked pending-review waiters rejected, its lock
   * cleared, and every per-PR key deleted, whether or not the PR is open.
   */
  const resetPrControllers = (ref: PrRef): void => {
    const ofRef = (key: string): boolean => legacyKey(refOfControllerKey(key)) === legacyKey(ref);
    for (const [key, waiters] of pendingReviewWaiters) {
      if (!ofRef(key)) continue;
      for (const w of waiters) {
        w.reject(new AccountChangedError("Identity changed while parked on pending review lock"));
      }
    }
    deleteKeys(pendingReviewWaiters, ofRef);
    deleteKeys(pendingReviewLocks, ofRef);
    deleteKeys(inFlightReviewRefreshes, ofRef);
    deleteKeys(reviewRefreshFailing, ofRef);
    deleteKeys(rollupRefreshFailing, ofRef);
    deleteKeys(boundedAckTokens, ofRef);
    deleteKeys(lastCompletedFingerprints, ofRef);
  };

  /** Drops one PR's viewer slice from `ctx`: its viewer review, pending discards and Viewed pushes. */
  const forgetViewerSlice = (ctx: IdentityContext, ref: PrRef): void => {
    const { dispatch: viewer } = perIdentity(ctx);
    viewer.viewerReviews.delete(legacyKey(ref));
    viewer.pendingDiscards.delete(changeKey(changeOnHost(ref)));
    // A provider without reviewed-file marks has no pushes to drop; its owed record stays on disk.
    if (hostCapabilities().reviewedFiles) viewer.viewedSync.forget(legacyKey(ref));
  };

  /**
   * Drops a PR's viewer slice from `from` and from the context of the session that serves it
   * (a retired context's went with it): its viewer review, pending discards, Viewed pushes.
   */
  const forgetPrViewerSlices = (ref: PrRef, from: IdentityContext | null): void => {
    const entry = sessions.peekEntry(ref);
    const holders = new Set([from, entry ? ctxOf(entry.session) : null]);
    for (const ctx of holders) {
      if (ctx && identities.isLive(ctx)) forgetViewerSlice(ctx, ref);
    }
  };

  /**
   * A PR leaves the context recorded as serving it (a migration, a provisional binding
   * moved, a rebind, a re-route off a retired context): its full per-PR controller reset,
   * its poller records (status, identity and queue observations, event baseline, reads in
   * flight: the next poll as the new identity never diffs against the old one's), its
   * viewer slice there, and its session leaves memory. The next open restores it from
   * disk as its new identity (with that identity's viewer file) or builds it. Nothing is
   * pushed into the new identity's Viewed flags (spec §5).
   */
  const leavePr = (ref: PrRef, from: IdentityContext | null): void => {
    resetPrControllers(ref);
    poller.forgetAccountState([ref]);
    forgetPrViewerSlices(ref, from);
    // Memory only: the disk session cache and every identity's viewer file stay.
    sessions.drop(ref);
  };

  // The launch's PR is opened before the window is: a broken PR ref fails
  // the launch rather than a later request. A PR another window owns (or no
  // room for it) is not broken: the launch goes on, and the tab says why.
  // With multiple identities, do not route on boot pre-open (ruling B1), and
  // do not abort server startup on auth/not-found errors so launching a private
  // PR whose owning identity is pinned still opens the UI cleanly.
  const refused: { message?: string } = {};
  const openInitialOnGitHub = async (ref: PrRef): Promise<GitHubSession | null> => {
    // The pre-open holds the PR's binding until its session is opening (S4-05).
    const releaseInitial = bindings.hold(ref);
    const initialEntry = await sessions
      .open(ref, boundDepsOf(await bindings.resolve(ref)))
      .finally(() => releaseInitial())
      .catch((error: unknown) => {
        if (
          error instanceof OwnedElsewhereError ||
          error instanceof OwnerBudgetError ||
          error instanceof LocalCopyGoneError
        ) {
          refused.message = error.message;
          return null;
        }
        // With several stored, another identity may open it from the tab: launch goes on.
        if (
          census().severalStored &&
          (error instanceof GitHubApiError ||
            error instanceof SignedOutError ||
            error instanceof AccountChangedError ||
            error instanceof git.GitError ||
            (error instanceof Error && /not found|inaccessible|SAML/i.test(error.message)))
        ) {
          return null;
        }
        throw error;
      });
    if (initialEntry) {
      seedFingerprints(ref, initialEntry.session);
      startCarryOver(ref, initialEntry.session);
    }
    return initialEntry?.session ?? null;
  };
  let currentInitialPr: GitHubChangeId | null = null;
  let pendingLaunchTarget: string | null = null;
  /** Why the launch's target is not open, for good: a page is told it for as long as purr runs. */
  let launchFailure: { target: string; message: string } | null = null;
  /** Whether what was asked for has been taken in, by `prepareLaunch`. */
  let launchKnown = false;
  let pendingResolution: { generation: number; promise: Promise<PrRef | null> } | null = null;
  /** When the last look-up of the launch's target ended, unless its account changed meanwhile. */
  let resolutionEndedAt = -Infinity;
  /** How long after that a page's launch has it looked up no more. */
  const RESOLUTION_HOLD_MS = 10_000;

  /**
   * Whether GitHub knows the repository purr was started in, for the account of now; its name is
   * the client's (`knownRepo`). That it doesn't, or a failure, is kept, so not asked again, for
   * `REPO_LOOKUP_HOLD_MS`.
   */
  const repoLookup = createCache<string, "known" | "unknown" | "failed">(
    {
      name: "startedInRepo",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: REPO_LOOKUP_HOLD_MS,
      maxEntries: 1,
    },
    { account, scope: engineScope, now },
    () => "",
  );
  /** The repository GitHub said last it doesn't know, for the account of now, as the remotes had it. */
  const unknownRepo = createCache<string, string | null>(
    {
      name: "startedInUnknownRepo",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { account, scope: engineScope },
    () => "",
  );
  const startedIn = (): string | null => {
    const known = unadmittedRootGithub.knownRepo();
    const remote = unadmittedRootGithub.remoteRepo();
    if (known === null) return unknownRepo.peek("")?.value === remote ? null : remote;
    return account.state().kind === "signed-out" ? remote : known;
  };

  /** Has the pages told what changed of `launchOutcome` or `startedIn`, if anything did. */
  const tellLaunchChanged = (): void => {
    if (!stopped) launchChanged();
  };
  /** Whether a page has read the launch: GitHub is asked for the repository's name for one only. */
  let repoNameWanted = false;
  const lookUpRepoName = (): void => {
    if (!repoNameWanted || stopped) return;
    if (unadmittedRootGithub.remoteRepo() === null || account.state().kind !== "signed-in") return;
    if (unadmittedRootGithub.knownRepo() !== null || repoLookup.peek("") !== undefined) return;
    void repoLookup
      .get("", async () => {
        try {
          await unadmittedRootGithub.currentRepo();
          return { kind: "ok", value: "known" };
        } catch (error) {
          if (isNotFoundOrInaccessible(error)) return { kind: "failure", value: "unknown" };
          const failure = classifyRemoteError(error, { now, errorTtlMs: REPO_LOOKUP_HOLD_MS });
          return failure.kind === "account"
            ? { kind: "account", value: "failed" }
            : { kind: "failure", value: "failed", retryAt: failure.retryAt };
        }
      })
      .then((answer) => {
        if (answer.value === "unknown" && answer.isCurrent()) {
          unknownRepo.put("", { kind: "ok", value: unadmittedRootGithub.remoteRepo() });
        }
        tellLaunchChanged();
      })
      // It rejects only as the engine has closed, when nobody is told.
      .catch(() => {});
  };
  /** Goes on from the read of the remotes, under way, over or begun by this. */
  const followRemotes = (): void => {
    void readRemotes()
      .then(() => {
        tellLaunchChanged();
        lookUpRepoName();
      })
      .catch(() => {});
  };
  engineScope.add(account.onChange(lookUpRepoName));
  /** GitHub is reached again: a look-up that failed is repeated at once. */
  const retryRepoName = (): void => {
    if (repoLookup.peek("")?.value === "failed") repoLookup.delete("");
    lookUpRepoName();
  };
  /** What came of the launch on this host, as far as it is known now. */
  const launchOutcome = (): LaunchOutcomePayload => {
    if (!launchKnown) return { kind: "pending" };
    const ref = currentInitialPr ? wireOrNull(currentInitialPr) : null;
    if (ref !== null) return { kind: "open", ref };
    if (launchFailure !== null) return { kind: "failed", ...launchFailure };
    if (pendingLaunchTarget === null) return { kind: "none" };
    if (account.state().kind !== "signed-in") return { kind: "sign-in", host };
    // Looked up and kept, it is the branch of a directory that has no PR.
    return { kind: pendingResolution === null ? "none" : "pending" };
  };

  const startPendingResolution = (): Promise<PrRef | null> | null => {
    const curGen = account.generation();
    if (pendingResolution !== null && pendingResolution.generation === curGen) {
      return pendingResolution.promise;
    }
    if (stopped || pendingLaunchTarget === null || account.state().kind !== "signed-in") {
      return null;
    }
    const targetToResolve = pendingLaunchTarget;
    let promise!: Promise<PrRef | null>;
    promise = (async () => {
      try {
        const resolved = await resolveLaunchTarget(unadmittedRootGithub, targetToResolve, {
          origin: hostProfile.web,
          capabilities: hostCapabilities(),
        });
        if (stopped || account.generation() !== curGen || account.state().kind !== "signed-in") {
          return null;
        }
        if (resolved) {
          currentInitialPr = githubId(resolved);
          pendingLaunchTarget = null;
          void (async () => {
            // The pre-open holds the PR's binding until its session is opening (S4-05).
            const release = bindings.hold(resolved);
            try {
              const ctx = await bindings.resolve(
                resolved,
                undefined,
                census().severalActing ? { route: {} } : undefined,
              );
              if (stopped) return;
              const entry = await sessions.open(resolved, boundDepsOf(ctx));
              if (stopped) return;
              seedFingerprints(resolved, entry.session);
              startCarryOver(resolved, entry.session);
            } finally {
              release();
            }
          })().catch(() => {
            // best-effort pre-open after sign-in
          });
        }
        return resolved;
      } catch (err: unknown) {
        if (
          err instanceof AccountChangedError ||
          err instanceof SignedOutError ||
          account.generation() !== curGen ||
          account.state().kind !== "signed-in"
        ) {
          return null;
        }
        pendingLaunchTarget = null;
        const message = err instanceof Error ? err.message : String(err);
        launchFailure = { target: launchTargetLabel(targetToResolve), message };
        return null;
      } finally {
        if (pendingResolution?.promise === promise) {
          pendingResolution = null;
          resolutionEndedAt = now();
        }
        tellLaunchChanged();
      }
    })();
    pendingResolution = { generation: curGen, promise };
    // It may end as it was before it began: told only of that, a page that read it meanwhile
    // would go on taking it for pending.
    tellLaunchChanged();
    return promise;
  };
  const lookUpForPage = (): void => {
    repoNameWanted = true;
    if (remotesRead.peek("") === undefined) followRemotes();
    lookUpRepoName();
    if (now() - resolutionEndedAt >= RESOLUTION_HOLD_MS) void startPendingResolution();
  };

  /** One pending-review write of the PR at a time; `writer` is the account it posts as. */
  const withPendingReviewLock = <T>(
    key: string,
    writer: Account,
    run: () => Promise<T>,
  ): Promise<T> => {
    // A removed identity's write is refused: there is no account left to write as.
    const writerCtx = identities.forAccount(writer);
    if (writerCtx !== undefined && !identities.isLive(writerCtx)) {
      return Promise.reject(new UnknownIdentityError());
    }
    const epochKey = writer.key();
    const epochOf = (): number => reviewLockEpochs.get(epochKey) ?? 0;
    const epochAtStart = epochOf();
    const previous = pendingReviewLocks.get(key) ?? Promise.resolve();

    let waiter: ParkedLockWaiter | undefined;
    const gatePromise = new Promise<void>((resolve, reject) => {
      waiter = { reject };
      let waiters = pendingReviewWaiters.get(key);
      if (!waiters) {
        waiters = new Set();
        pendingReviewWaiters.set(key, waiters);
      }
      waiters.add(waiter);
      void previous
        .catch(() => undefined)
        .then(() => {
          if (waiters?.has(waiter!)) {
            waiters.delete(waiter!);
            if (waiters.size === 0) pendingReviewWaiters.delete(key);
            resolve();
          }
        });
    });

    const next = gatePromise.then(() => {
      if (epochOf() !== epochAtStart) {
        throw new AccountChangedError("Account changed while parked on pending review lock");
      }
      return run();
    });

    const settled = next.catch(() => undefined);
    pendingReviewLocks.set(key, settled);
    void settled.then(() => {
      if (pendingReviewLocks.get(key) === settled) {
        pendingReviewLocks.delete(key);
      }
    });

    return next;
  };

  /**
   * A GitHub PR's pending review (`pendingOrCreate`), under the PR's pending-review lock:
   * `writer` is the account the review is written as.
   */
  const getOrCreatePendingReview = (
    repo: string,
    number: number,
    change: ChangeOperations,
    create: (() => Promise<string>) | null,
    writer: Account,
  ): Promise<PendingOrCreated> =>
    withPendingReviewLock(legacyKeyAsGivenOfSlug(repo, number), writer, () =>
      pendingOrCreate(change, create),
    );

  /** A GitHub PR's pending review, got or created under its lock as `writer`. */
  const lockedPendingReview =
    (repo: string, number: number, change: ChangeOperations, writer: Account): PendingReviewOf =>
    (create) =>
      getOrCreatePendingReview(repo, number, change, create, writer);

  /** The viewer's pending review on a PR, started empty when there is none; answers its id. */
  const ensurePendingReview = (
    repo: string,
    number: number,
    change: ChangeOperations,
    writer: Account,
  ): Promise<string> =>
    startedPendingReview(change, lockedPendingReview(repo, number, change, writer));

  /**
   * Adds one comment to the viewer's pending review: the one path both the online route and the
   * outbox replay take (`addToPendingReview`), under the PR's pending-review lock.
   */
  const addPendingReviewComment = (
    repo: string,
    number: number,
    change: ChangeOperations,
    input: AddReviewThreadInput,
    writer: Account,
  ): Promise<void> =>
    addToPendingReview(change, input, lockedPendingReview(repo, number, change, writer));

  /**
   * A review (not single) comment at an earlier PR commit — see
   * src/commitAnchor.ts. With no pending review yet, the review starts AT
   * the commit, ranges included. Joining an existing one takes single lines
   * only (the shared `commentModes` rule).
   */
  const addReviewCommentAtCommit = async (
    session: GitHubSession,
    commit: string,
    input: outbox.OutboxCommentInput & { subjectType: "LINE" },
    gh: GitHub,
  ): Promise<void> => {
    const change = changeOperationsOf(session, gh, hostCapabilities());
    await addToPendingReviewAt(
      change,
      commit,
      input,
      lockedPendingReview(session.repo, session.pr.number, change, gh.account),
    );
  };

  const makeReplayDeps = (gh: GitHub, ctx: IdentityContext): outbox.ReplayDeps => {
    /** The operations on the PR an outbox posts to, through `gh`. */
    const operationsOn = (target: PrTarget): ChangeOperations =>
      githubChangeOperations(
        gh,
        { repo: target.repo, number: target.number, id: target.pullRequestId },
        hostCapabilities(),
      );
    return {
      ownerCanSend: (owner) => {
        const current = ctx.account.state();
        return (
          current.kind === "signed-in" &&
          isSamePrincipal(current.principal, owner) &&
          ctx.account.confirmed()
        );
      },
      // A review-mode entry queued while the PR's provider had pending reviews: refused where it
      // has none, so the entry stays queued with that reason (its `syncError`) for the viewer to
      // edit or delete, and no pending review is started.
      addReviewComment: async (repo, number, pullRequestId, input) => {
        requireCapability(hostCapabilities(), "batchedReview");
        return addPendingReviewComment(
          repo,
          number,
          operationsOn({ repo, number, pullRequestId }),
          input,
          gh.account,
        );
      },
      addSingleComment: (target, commitId, input) =>
        operationsOn(target).postComment(commitId, input),
      replyToThread: (target, threadId, text) => operationsOn(target).reply(threadId, text),
      addConversationComment: (target, text) => operationsOn(target).postConversationComment(text),
      onReviewPublished: async (repo, number) => {
        const [owner = "", name = ""] = repo.split("/");
        const ref = { owner, repo: name, number };
        const served = sessions.peek?.(ref);
        // Re-reads through `served`'s own identity: `served`'s last-reviewed baseline spans all of
        // `you`, so another identity's synced review/reply on this PR moves `served`'s baseline too.
        if (served) await reviewPublished(ref, served);
      },
      onPrSynced: (repo, number) => {
        const [owner = "", name = ""] = repo.split("/");
        const ref = { owner, repo: name, number };
        const key = legacyKey(ref);
        perIdentity(ctx).dispatch.viewerReviews.delete(key);
        sharedReviews.delete(key);
        const entry = sessions.peekEntry(ref);
        if (entry) {
          entry.reviewPayloadStale = true;
          entry.reviewStaleGen += 1;
          eventBroker.publishReviewChanged(changeOnHost(ref));
        }
      },
    };
  };

  /**
   * Acknowledges a change of `entry`'s outbox at the change, in the review's own stamp domain
   * (as a posted write is): its receipt, the one its operation id records and its answer
   * carries, whatever the review read after it answers. Every review answer that merges the
   * outbox from now on includes it (`outboxStamp`). A change that leaves writes queued to be
   * posted is `queued`; a removal queues nothing, and is the outbox's alone (`outbox`).
   */
  const acknowledgeOutboxChange = (
    entry: SessionEntry,
    ref: PrRef,
    queued: boolean,
  ): WriteReceipt => {
    const ack = acknowledgeReviewWrite(entry, ref);
    entry.outboxAck = ack;
    const committed = entry.session.ledger.revision;
    return queued ? { committed, ack, queued: true } : { committed, ack, outbox: true };
  };

  /**
   * Accepts one comment-ish mutation into the PR's outbox and answers with
   * the offline payload (last-known threads + the outbox as local comments)
   * — the same shape a successful online mutation returns, so the client
   * needs no special casing beyond the `local` markers.
   */
  const acceptIntoOutbox = (
    ownerEntry: SessionEntry,
    ref: PrRef,
    entry: outbox.OutboxEntryInput,
  ): ReviewWriteAnswer => {
    const session = ownerEntry.session;
    const curState = (session.account ?? account).state();
    const owner = curState.kind === "signed-in" ? curState.principal : undefined;
    outbox.addEntry(
      session.repo,
      session.pr.number,
      session.pr.id,
      entry,
      owner,
      hostStateDir(session),
    );
    const receipt = acknowledgeOutboxChange(ownerEntry, ref, true);
    return { ...getOfflineReviewPayload(ownerEntry), receipt };
  };

  /**
   * The `on-demand` trigger: the first blame or file-history request against a
   * managed shallow clone starts the download. Under `after-open` the job is
   * already running and `ensure` is a no-op; under `never` nothing starts here
   * at all — only an explicit `POST …/deepen` does.
   *
   * Fired BEFORE the git call, and never awaited: blame and history are served
   * from whatever depth the clone has right now, annotated, rather than made to
   * wait minutes for a download.
   */
  const ensureHistoryOnDemand = (session: Session): void => {
    // Only GitHub's clones are downloaded shallow; a local change's clone holds its history.
    if (!review.isGitHubSession(session)) return;
    if (!deepen || !session.clone?.managed || session.clone.history !== "shallow") return;
    if (effectiveHistoryPolicy() !== "on-demand") return;
    // Fetched as the session's identity (spec §8.3).
    deepen
      .ensure(session.dir, session.repo, { github: ctxOf(session).github })
      .catch((error: unknown) => {
        console.error(
          `purr: starting the history download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  };

  /** Where a GitHub PR comes from: its binding's identity, its poller and its shallow clone. */
  const githubHost: ChangeHost = {
    scopeDeps: changeScopeDeps,
    prepareScopes,
    ensureHistory: ensureHistoryOnDemand,
    artifactRead: artifactReadOf,
    previewIncarnation: (change) => {
      const incarnation =
        change.kind === "github" ? bindings.incarnationOf(change.ref)?.incarnation : undefined;
      if (incarnation === undefined) throw new BindingGoneError();
      return incarnation;
    },
  };

  /**
   * The client a deepen of `owner/repo`'s clone fetches through when no one session asked for
   * it: an identity that reads that repo, which is one serving an open session of it, then a
   * live pinned one serving any PR of it (never built here: no credential read). One that can
   * write now is preferred, so the job does not wait; else the first; else the default's.
   */
  const deepenClientOf = (owner: string, repo: string): GitHub => {
    const wanted = `${owner}/${repo}`.toLowerCase();
    const ofRepo = (ref: PrRef): boolean => `${ref.owner}/${ref.repo}`.toLowerCase() === wanted;
    const readers: IdentityContext[] = [];
    for (const ref of sessions.openRefs()) {
      const session = ofRepo(ref) ? sessions.peek(ref) : undefined;
      if (session) readers.push(ctxOf(session));
    }
    for (const ctx of identities.live()) {
      if (ctx !== identities.default && bindings.servedRefs(ctx).some(ofRepo)) readers.push(ctx);
    }
    return (readers.find((ctx) => ctx.account.canWrite()) ?? readers[0] ?? identities.default)
      .github;
  };
  /**
   * Has the missing history of a clone of `slug` downloaded with the client `reader` answers,
   * where clones' history is downloaded on demand and this one is shallow
   * (`serveRepoRead`'s `ensureHistory`).
   */
  const historyDownload =
    (slug: string, reader: () => GitHub) =>
    async (selected: string, dir: string): Promise<void> => {
      if (
        deepen &&
        effectiveHistoryPolicy() === "on-demand" &&
        isManagedCloneDir(selected) &&
        (await git.cloneHistoryOf(dir)) === "shallow"
      ) {
        deepen.ensure(selected, slug, { github: reader() }).catch((error: unknown) => {
          console.error(
            `purr: starting the history download failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    };

  const readAndAdoptReviewPayload = async (
    entry: SessionEntry,
    ref: PrRef,
    reconcile = false,
  ): Promise<{
    payload: ReviewPayload;
    outcome: "adopted" | "offline-fallback" | "superseded";
  }> => {
    const readSeq = nextReviewRevision(changeOnHost(ref));
    const genAtStart = entry.reviewStaleGen;
    const { account: ctxAccount } = ctxOf(entry.session);
    const accountGenAtStart = ctxAccount.generation();
    const read = await getReviewPayload(entry.session, reconcile);
    const payload: ReviewPayload = read.offline
      ? getOfflineReviewPayload(entry)
      : { ...read, stamp: { epoch: entry.reviewEpoch, revision: readSeq } };
    if (readSeq < entry.reviewAdoptedSeq) {
      return {
        payload: read.offline ? payload : mergeReviewOutbox(entry, payload),
        outcome: "superseded",
      };
    }
    if (ctxAccount.generation() !== accountGenAtStart || sessions.peekEntry(ref) !== entry) {
      return {
        payload: read.offline ? payload : mergeReviewOutbox(entry, payload),
        outcome: "superseded",
      };
    }
    if (!payload.offline) {
      entry.reviewAdoptedSeq = readSeq;
      entry.reviewPayload = payload;
      rememberReview(entry.session, ref, payload);
      if (useSessionCache) {
        sessionCache.saveReviewPayload(
          ref,
          payload,
          ctxAccount.host().host,
          { ...sessionCache.defaultSessionCacheDeps, account: ctxAccount },
          cacheWriteContext(ctxAccount, Boolean(entry.viewerStale), youLogins()),
        );
      }
      if (entry.reviewStaleGen === genAtStart) {
        entry.reviewPayloadStale = false;
      }
      // A fresh review read as the session's identity (not an offline fallback).
      noteServedRead(ctxOf(entry.session), accountGenAtStart, ref, entry.session);
      return { payload: mergeReviewOutbox(entry, payload), outcome: "adopted" };
    }
    return { payload, outcome: "offline-fallback" };
  };

  const updateReviewPayload = async (
    entry: SessionEntry,
    ref: PrRef,
    reconcile = false,
  ): Promise<ReviewPayload> => (await readAndAdoptReviewPayload(entry, ref, reconcile)).payload;

  /**
   * Refuses a comment edit made from a stale body (`refuseStaleComment`), rereading the review
   * first: the one served was read before the comment changed, and the next edit starts from
   * what it shows. Best-effort: a failed read leaves the refusal as it is.
   */
  const refuseStaleGithubComment = async (
    entry: SessionEntry,
    ref: PrRef,
    change: Pick<ChangeOperations, "commentBody">,
    kind: CommentKind,
    id: string,
    base: string | undefined,
  ): Promise<void> => {
    try {
      await refuseStaleComment(change, kind, id, base);
    } catch (error) {
      if (error instanceof CommentConflictError) {
        await updateReviewPayload(entry, ref).catch(() => undefined);
      }
      throw error;
    }
  };

  const acknowledgeAndReadReview = async (
    entry: SessionEntry,
    ref: PrRef,
    lease: Lease,
    reconcile = false,
  ): Promise<ReviewWriteAnswer> => {
    requireCurrent(entry, lease);
    const entryCtx = ctxOf(entry.session);
    const peeked = sessions.peekEntry(ref);
    const current = peeked && ctxOf(peeked.session) === entryCtx ? peeked : entry;
    const ack = acknowledgeReviewWrite(current, ref);
    const receipt = (): WriteReceipt => ({ committed: entry.session.ledger.revision, ack });
    try {
      const payload = await updateReviewPayload(current, ref, reconcile);
      requireCurrent(entry, lease);
      return {
        ...payload,
        receipt: receipt(),
        ...(payload.offline ? { writeUnconfirmed: true } : {}),
      };
    } catch (error) {
      if (
        !entryCtx.account.isCurrent(lease) ||
        error instanceof AccountChangedError ||
        error instanceof SignedOutError ||
        error instanceof DisposedError
      )
        throw error;
      return { ...getOfflineReviewPayload(current), receipt: receipt(), writeUnconfirmed: true };
    }
  };

  /**
   * The answer to a change of the outbox alone: the review read after it, best-effort (the
   * last-known review with the outbox merged when the read fails), carrying `receipt`, the one
   * the change recorded (`acknowledgeOutboxChange`).
   */
  const answerOutboxWrite = async (
    entry: SessionEntry,
    ref: PrRef,
    receipt: WriteReceipt,
  ): Promise<ReviewWriteAnswer> => ({
    ...(await updateReviewPayload(entry, ref).catch(() => getOfflineReviewPayload(entry))),
    receipt,
  });

  /**
   * Edits or deletes a local (unsynced) comment, `local:<entry id>`: an outbox write with no
   * GitHub round trip, so it works offline and online (a kept syncError entry included). An entry
   * the session's identity has not, or may not change, is refused (`BadRequest`).
   */
  const editLocalComment = async (
    entry: SessionEntry,
    ref: PrRef,
    lease: Lease,
    id: string,
    edit: { kind: "edit"; body: string; base?: string | undefined } | { kind: "delete" },
  ): Promise<ReviewWriteAnswer> => {
    requireCurrent(entry, lease);
    const entryId = outbox.fromLocalId(id);
    const stateDirectory = hostStateDir(entry.session);
    const updateBody = (body: string, base: string | undefined): boolean => {
      try {
        return outbox.updateEntryBody(
          outboxChangeOf(entry.session),
          entryId,
          body,
          stateDirectory,
          lease.principal,
          base,
        );
      } catch (error) {
        if (error instanceof outbox.OutboxBodyChangedError) {
          throw new CommentConflictError(error.current);
        }
        throw error;
      }
    };
    const changed =
      edit.kind === "edit"
        ? updateBody(edit.body, edit.base)
        : outbox.removeEntries(
            outboxChangeOf(entry.session),
            [entryId],
            stateDirectory,
            lease.principal,
          ) > 0;
    if (!changed) throw new BadRequest(`no local comment with id ${id}`);
    return answerOutboxWrite(entry, ref, acknowledgeOutboxChange(entry, ref, true));
  };

  triggerBackgroundReviewRefresh = (entry: SessionEntry, ref: PrRef): void => {
    if (!connectivity.isOnline()) return;
    const key = legacyKey(ref);
    if (inFlightReviewRefreshes.has(key)) return;
    const { account: ctxAccount } = ctxOf(entry.session);
    const genAtStart = ctxAccount.generation();

    let promise!: Promise<void>;
    promise = (async () => {
      try {
        let outcome: ReviewPayloadUpdateOutcome;
        try {
          const res = await readAndAdoptReviewPayload(entry, ref, true);
          outcome = res.outcome;
        } catch (error: unknown) {
          if (
            error instanceof AccountChangedError ||
            error instanceof SignedOutError ||
            error instanceof DisposedError ||
            isUnauthorized(error)
          ) {
            throw error;
          }
          outcome = "failed";
        }
        if (ctxAccount.generation() !== genAtStart) {
          return;
        }
        if (outcome === "adopted" || outcome === "superseded") {
          reviewRefreshFailing.delete(key);
          eventBroker.publishReviewChanged(changeOnHost(ref));
        } else {
          entry.reviewPayloadStale = true;
          if (!reviewRefreshFailing.has(key)) {
            reviewRefreshFailing.add(key);
            if (outcome === "offline-fallback") {
              console.error(
                `purr: background review refresh failed for ${labelOf(ref)}: offline fallback`,
              );
            }
          }
        }
      } catch (error) {
        if (ctxAccount.generation() !== genAtStart) {
          return;
        }
        entry.reviewPayloadStale = true;
        if (!reviewRefreshFailing.has(key)) {
          reviewRefreshFailing.add(key);
          console.error(
            `purr: background review refresh failed for ${labelOf(ref)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        if (inFlightReviewRefreshes.get(key) === promise) {
          inFlightReviewRefreshes.delete(key);
        }
      }
    })();

    inFlightReviewRefreshes.set(key, promise);
  };

  /**
   * The PRs `ctx` owns now, by controller key: those recorded as served by it. A PR with no
   * record (no request resolved it since a migration, or ever: a merge reconciled from disk, a
   * background acknowledgement) is held by the context its binding resolves to; unbound, the
   * default's. Read by each reset when it runs: the default's migration runs first, and the PRs
   * it moves have had their own full reset.
   */
  const ownedBy = (ctx: IdentityContext): ((key: string) => boolean) => {
    const owned = new Set(bindings.servedRefs(ctx).map(legacyKey));
    return (key) => {
      const ref = refOfControllerKey(key);
      if (owned.has(legacyKey(ref))) return true;
      return bindings.servedBy(ref) === null && bindings.heldBy(ref) === ctx;
    };
  };

  /**
   * An account change resets its identity's per-PR controllers, selected by record (`ownedBy`)
   * so a PR no longer open is cleared too, and its open sessions' commit checks and older
   * reviews.
   */
  const resetControllers = (ctx: IdentityContext): void => {
    const owns = ownedBy(ctx);
    const epochKey = ctx.account.key();
    reviewLockEpochs.set(epochKey, (reviewLockEpochs.get(epochKey) ?? 0) + 1);
    for (const [key, waiters] of pendingReviewWaiters) {
      if (!owns(key)) continue;
      for (const w of waiters) {
        w.reject(new AccountChangedError("Account changed while parked on pending review lock"));
      }
    }
    deleteKeys(pendingReviewWaiters, owns);
    deleteKeys(pendingReviewLocks, owns);
    if (ctx === identities.default) pendingResolution = null;
    forgetOlderReviewPaging(ctx.account);
    deleteKeys(inFlightReviewRefreshes, owns);
    deleteKeys(lastCompletedFingerprints, owns);
    deleteKeys(rollupRefreshFailing, owns);
    deleteKeys(reviewRefreshFailing, owns);
    deleteKeys(boundedAckTokens, owns);
    const ctxEntries = openEntriesOf(ctx);
    resetReconciles({ account: ctx.account, sessions: ctxEntries.map((e) => e.entry.session) });
    for (const { entry } of ctxEntries) {
      entry.session.commitChecks = undefined;
      entry.session.commitChecksGeneration = undefined;
      entry.session.commitChecksCursor = undefined;
      // Drains the switch abandoned never settle; the poller retries
      // failed ones under the new account.
      if (entry.session.commitChecksPaging === "loading") {
        entry.session.commitChecksPaging = "failed";
      }
      if (entry.session.commitsPaging === "loading") entry.session.commitsPaging = "failed";
    }
  };
  registerAccountScoped(account, engineScope, {
    name: "serverControllers",
    reset: () => resetControllers(identities.default),
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, engineScope, {
      name: "serverControllers",
      reset: () => resetControllers(ctx),
    }),
  );
  /**
   * `mergesInFlight` is one shared map, the double-submit guard (mergeService). An account
   * change frees only the keys its own writes hold (a stack merge holds every layer's), so a
   * default change never admits a second merge another identity is running.
   */
  const resetMergesInFlight = (ctx: IdentityContext): void => {
    for (const [key, hold] of mergesInFlight) {
      if (hold.writer === ctx.account) mergesInFlight.delete(key);
    }
  };
  registerAccountScoped(account, engineScope, {
    name: "mergesInFlight",
    reset: () => resetMergesInFlight(identities.default),
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, engineScope, {
      name: "mergesInFlight",
      reset: () => resetMergesInFlight(ctx),
    }),
  );

  let triggerReplay: ((ctx: IdentityContext) => void) | undefined;

  /**
   * Drops `ctx`'s viewer slices (a principal change): each of its open sessions' viewer
   * state, then its pending discards and Viewed pushes.
   */
  const dropViewerSlices = (ctx: IdentityContext): void => {
    const { dispatch: viewer } = perIdentity(ctx);
    // 1. Per open session: drop viewerLogin, lastReview, reviewCommits, reviewPayload, pending review
    for (const { ref, entry } of openEntriesOf(ctx)) {
      review.dropSessionViewerState(entry.session);
      entry.reviewPayload = undefined;
      entry.reviewPayloadStale = true;
      entry.viewerStale = true;
      viewer.viewerReviews.delete(legacyKey(ref));
    }

    // 5. Clear pending discards and cancel active viewed sync
    viewer.pendingDiscards.clear();
    viewer.viewedSync.stop();
  };

  /** Follows `ctx`'s principal: a change to another user, or a sign-out, drops its viewer slices. */
  const watchPrincipal = (ctx: IdentityContext): (() => void) => {
    const { account: ctxAccount } = ctx;
    const initialAccountState = ctxAccount.state();
    let lastKnownPrincipal: Principal | null =
      initialAccountState.kind === "signed-in" ? initialAccountState.principal : null;

    return ctxAccount.onChange(({ previous }) => {
      conversations.sweep();
      if (previous !== null) {
        lastKnownPrincipal = previous;
      }

      const curState = ctxAccount.state();
      if (curState.kind === "unverified") {
        // Unverified permits reads; wait for candidate verification before deciding identity change vs rotation
        return;
      }

      const effectiveNext = curState.kind === "signed-in" ? curState.principal : null;
      const effectivePrevious = previous ?? lastKnownPrincipal;

      if (effectiveNext !== null && ctxAccount.canWrite() && connectivity.isOnline()) {
        triggerReplay?.(ctx);
      }

      if (isSamePrincipal(effectivePrevious, effectiveNext)) {
        // Rotation: keep caches and session state
        lastKnownPrincipal = effectiveNext;
        return;
      }

      lastKnownPrincipal = effectiveNext;

      // Principal changed (different {host, userId}, or signed out)
      dropViewerSlices(ctx);
      if (effectiveNext === null) {
        // Release any deepen job waiting on this signed-out context so another identity can take over.
        deepen?.release(ctx.github);
      }
    });
  };
  const stopAccountChanges = watchPrincipal(identities.default);
  unlessMade.defer(stopAccountChanges);
  eachPinnedContext(watchPrincipal);
  const storedIdentityStatuses = (): StoredIdentityStatus[] => {
    const known = census();
    const retrying = new Set(keychainRetryUserIds());
    return known.stored.map(({ userId, login, label, color }) => ({
      userId,
      login,
      label: label ?? null,
      color,
      canAct: known.acting.some((i) => i.userId === userId),
      status: known.statusOf(userId),
      keychainRetry: retrying.has(userId),
    }));
  };
  /** The host's auth routes whose answer has yet to go out, and whether the accounts changed. */
  let authRoutesRunning = 0;
  let authChangeHeld = false;
  /**
   * Tells the pages of the accounts, once no auth route of the host is running: a page that reads
   * the accounts before its own sign-in or sign-out is answered takes that answer for a stale one.
   */
  const publishAuthChanged = (): void => {
    authChangeHeld = authRoutesRunning > 0;
    if (!authChangeHeld) eventBroker.publishAuthChanged(host);
  };
  /** Counts an auth route as running until `res` has been sent, or its client is gone. */
  const authRouteRuns = (res: ServerResponse): void => {
    if (res.closed || res.destroyed) return;
    authRoutesRunning += 1;
    let running = true;
    const over = (): void => {
      if (!running) return;
      running = false;
      authRoutesRunning -= 1;
      if (authChangeHeld) publishAuthChanged();
    };
    res.once("finish", over);
    res.once("close", over);
  };
  /** Whether the pages are about to be told of the accounts. */
  let tellingAccounts = false;
  /**
   * Has the pages read the host's auth answer again, once for all that changes in one go: a
   * switch moves the revision, the identities and who can act together. A page only reads the
   * answer on it, which changes nothing, so telling never leads to more telling.
   */
  const tellAccountsChanged = (): void => {
    if (tellingAccounts) return;
    tellingAccounts = true;
    queueMicrotask(() => {
      tellingAccounts = false;
      publishAuthChanged();
      tellLaunchChanged();
    });
  };
  // The revision of any account, with or without a change of user (`Account.onChange` leaves out
  // a credential still being checked after a sign-out).
  registerAccountScoped(account, engineScope, { name: "accounts", reset: tellAccountsChanged });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, engineScope, {
      name: "accounts",
      reset: tellAccountsChanged,
    }),
  );
  // Kept as one last-seen list because `SettingsStore` has no change listener and choices
  // combine stored entries with live pinned accounts.
  let lastIdentityStatuses = storedIdentityStatuses();
  const publishIfIdentitiesChanged = (alreadyPublished?: readonly string[]): boolean => {
    const previous = lastIdentityStatuses;
    const next = storedIdentityStatuses();
    if (sameIdentityStatuses(previous, next)) return false;
    lastIdentityStatuses = next;
    // With at most one stored identity before and after, every tab's choices stay empty.
    if (previous.length <= 1 && next.length <= 1) return false;
    // The public auth answer changed (membership, a status, a login, a label or colour, who
    // can act): every window reads it again.
    tellAccountsChanged();
    // The set of logins that count as "you" changed: every open session's since-review
    // baseline was read with the old set, so its viewer state is stale. Refreshed through the
    // viewer refresh (which publishes to every window), not throttled by an earlier attempt.
    // One already in flight read with the old set, so it cannot clear the flag: once it
    // settles, the session (still stale) reads again with the current set.
    if (youOfStatuses(previous) !== youOfStatuses(next)) {
      for (const ref of sessions.openRefs()) {
        const entry = sessions.peekEntry(ref);
        if (!entry) continue;
        entry.viewerStale = true;
        entry.lastViewerRefreshAttemptAt = undefined;
        const refresh = (): void => {
          if (sessions.peekEntry(ref) !== entry) return;
          triggerViewerRefresh(
            ref,
            entry,
            ctxOf(entry.session).account,
            refreshViewerStateForEntry,
          );
        };
        const inFlight = entry.viewerRefresh;
        if (inFlight?.generation === ctxOf(entry.session).account.generation()) {
          void inFlight.promise.then(refresh, refresh);
        } else refresh();
      }
    }
    // A status alone (the active identity, a keychain refusal) leaves every tab's choices.
    if (sameIdentityChoices(previous, next)) return false;
    for (const ref of bindings.boundRefs()) {
      if (!alreadyPublished?.includes(legacyKey(ref))) publishPrActing(ref);
    }
    return true;
  };
  engineScope.add(
    account.onChange(({ generation }) => {
      const alreadyPublished =
        defaultMigration?.generation === generation ? defaultMigration.keys : undefined;
      defaultMigration = null;
      publishIfIdentitiesChanged(alreadyPublished);
    }),
  );
  // A stored identity's GitHub login was renamed: the account adopts it (no transition, so
  // revision, sessions and viewer slices stay) and the status list's `login` tells every bound
  // PR. Only with two or more stored identities (the login is in "you"): one writes nothing.
  const followLoginRename = (ctx: IdentityContext): (() => void) => {
    // Every review read observes the rename again while it is not adopted, so a write that
    // keeps failing would log once per read: log the first failure until an adoption settles.
    let failureLogged = false;
    return ctx.account.onLoginObserved((observed) => {
      if (!census().severalStored) return;
      void ctx.account
        .adoptLogin(observed)
        .then((changed) => {
          failureLogged = false;
          if (changed) publishIfIdentitiesChanged();
        })
        .catch((error: unknown) => {
          if (failureLogged) return;
          failureLogged = true;
          console.error("purr: adopting a renamed GitHub login failed:", error);
        });
    });
  };
  engineScope.add(followLoginRename(identities.default));
  eachPinnedContext(followLoginRename);
  // A pinned identity's account revision moves independently of the default's (keychain retry,
  // sign-in, generation bump); tell every PR tab currently served by it to re-read its acting
  // answer, and every bound PR when the stored identities' `(userId, login, canAct)` list changed
  // (including when its first load settles signed out). With one identity there are no pinned
  // contexts.
  eachPinnedContext((ctx) => {
    let stopped = false;
    let lastRevision = ctx.account.revision();
    const onSettled = (): void => {
      if (stopped || !identities.isLive(ctx)) return;
      // Loaded, it has a revision to answer (`HostAuthPayload`), whatever its state.
      tellAccountsChanged();
      publishIfIdentitiesChanged();
    };
    void ctx.account.ready.then(onSettled, onSettled);
    const off = ctx.account.onChange(() => {
      const publishedAll = publishIfIdentitiesChanged();
      const nextRevision = ctx.account.revision();
      if (nextRevision === lastRevision) return;
      lastRevision = nextRevision;
      if (publishedAll) return;
      for (const ref of bindings.servedRefs(ctx)) publishPrActing(ref);
    });
    return () => {
      stopped = true;
      off();
    };
  });

  // A removed user's context retires: its sessions lose their viewer slices and leave memory,
  // so their next request answers 409 account-changed.
  engineScope.add(
    identities.onRetired((ctx) => {
      dropViewerSlices(ctx);
      // Its PRs' per-PR controllers too: a context already signed out retires with no
      // generation move to reset them.
      resetControllers(ctx);
      // And what the poller holds for them, now: a retirement moves no generation, and their
      // next reads (begun after this, as the identity they read as now) must not be dropped.
      poller.forgetAccountState(bindings.servedRefs(ctx));
      for (const { ref } of openEntriesOf(ctx)) sessions.drop(ref);
      // A history download running as it would wait forever for its account to be writable.
      deepen?.release(ctx.github);
      // What listens to its account goes now rather than with the engine.
      poller.unwatchAccount(ctx.account);
      annotationsCache.forgetAccount(ctx.account);
    }),
  );

  /**
   * Runs one review write through the single write path, then the shared
   * after-write steps: derived views are reset, and any All-changes verdict
   * flip is pushed to GitHub's Viewed checkbox (after local persistence).
   */
  const runReviewWrite = async (
    entry: SessionEntry,
    ref: PrRef,
    write: ReviewWrite,
  ): Promise<MarkBatchResponse> => {
    const { response, headChanges } = await prefetchedReviewWrite(entry.session, write);
    if (headChanges.length > 0) pushImplicitViewed(entry.session, ref, headChanges);
    return response;
  };

  const handleMarksBatch = async (
    entry: SessionEntry,
    ref: PrRef,
    batch: MarkBatchRequest,
  ): Promise<MarkBatchResponse> => await runReviewWrite(entry, ref, reviewWriteOfBatch(batch));

  /** Rebuilds `ref`'s session as `ctx`, the identity its request resolved. */
  const rebuildForRefresh = async (ref: PrRef, ctx: IdentityContext): Promise<SessionEntry> => {
    requireOnline();
    try {
      return await sessions.rebuild(ref, { bound: boundDepsOf(ctx) });
    } catch (error) {
      if (error instanceof git.GitError && git.isGitNetworkErrorText(error.stderr)) {
        connectivity.reportGitHubFailure(new GitHubNetworkError(error.message, { cause: error }));
      } else {
        connectivity.reportGitHubFailure(error);
      }
      throw error;
    }
  };

  /**
   * A repo read of the change's own repository, in its session's clone (both methods), read as
   * the PR's identity. The repository is the one its session opened at: where the PR is now,
   * which a renamed or transferred repository moved it to, never the slug the locator still
   * names.
   */
  const repoRoute: GitHubServe = {
    direct: async ({ req, res, url, body, params, served, checkRawIncarnation, openSession }) => {
      if (req.method === "GET" && params[3] === "raw") checkRawIncarnation();
      const { session } = await openSession();
      const [owner = "", name = ""] = session.repo.split("/");
      const read = scopedRepoRead(params, { owner, repo: name });
      const identity = served();
      return await serveRepoRead(res, url, req.method, body, {
        ...read,
        select: async () => session.dir,
        change: changeOnHost({ owner: read.owner, repo: read.repo, number: 0 }),
        // Its line history is read for the PR's own session, as the PR route's is.
        producer: () => session,
        // Its history is downloaded as the PR's binding, never another PR's identity.
        ensureHistory: historyDownload(`${read.owner}/${read.repo}`, () => identity.github),
        rawCache: SCOPED_BYTES_CACHE,
        checkRawIncarnation,
      });
    },
  };
  /** One note edited (`PATCH`) or removed (`DELETE`), as the change's writes run. */
  const noteRoute: GitHubServe = {
    direct: async ({ req, res, ref, body, params, openSession }) => {
      const entry = await openSession();
      return sendJson(
        res,
        200,
        await noteIdRoute(req.method, githubRouteChange(entry, ref, githubHost), params, body),
      );
    },
  };
  /** The tab's identity for a PR: read (`GET`), answered (`PUT`), or its remembered choice forgotten. */
  const actingRoute: GitHubServe = {
    direct: async ({ req, res, ref, body, stamp }) => {
      let remembered: RememberOutcome = "skipped";
      if (req.method === "PUT") {
        const { userId, remember } = asActingBody(body, host);
        const key = legacyKey(ref);
        const prevActing = bindings.acting(ref);
        const prevUnconfirmedCtx =
          prevActing !== null &&
          prevActing.identity.userId !== userId &&
          !prevActing.ctx.account.confirmed()
            ? prevActing.ctx
            : null;
        // Capture deferred Viewed pushes before `rebind` -> `leavePr` drops `prevUnconfirmedCtx`'s slice.
        const targetLivePrincipal = (() => {
          if (!prevUnconfirmedCtx) return null;
          const liveTarget = identities.liveFor({ userId });
          const st = liveTarget?.account.state();
          return st?.kind === "signed-in" ? st.principal : null;
        })();
        const prevSync = prevUnconfirmedCtx
          ? perIdentity(prevUnconfirmedCtx).dispatch.viewedSync
          : null;
        const prevHadDeferredPushes =
          prevSync !== null &&
          (targetLivePrincipal !== null
            ? prevSync.willOweOnSwitch(key, targetLivePrincipal)
            : prevSync.syncStatus(key).pending.length > 0);
        const answer = await bindings.rebind(ref, { userId }, namedIdentityOf(req, host), remember);
        remembered = answer.remember;
        if (prevHadDeferredPushes) {
          const nextActing = bindings.acting(ref);
          const nextState = nextActing?.ctx.account.state();
          if (
            nextActing !== null &&
            prevActing !== null &&
            nextActing.identity.userId !== prevActing.identity.userId &&
            nextState?.kind === "signed-in"
          ) {
            perIdentity(nextActing.ctx).dispatch.viewedSync.markOwed(key, nextState.principal);
          }
        }
      } else if (req.method === "DELETE") {
        // A stale tab naming another identity was refused at the entry (identity-changed).
        await bindings.forget(ref, asForgetRememberedBody(body, host));
      }
      const acting = bindings.acting(ref);
      if (acting === null) {
        // Unbound: no identity is known yet. Signed out, the default answers signed-out as
        // every PR route does; otherwise (a legacy install offline, a sign-in not yet
        // recorded) the default serves the PR unbound and the tab names no identity.
        const { account: defaultAccount } = identities.default;
        if (defaultAccount.state().kind === "signed-out") throw new SignedOutError("signed out");
        stamp(defaultAccount);
        const unbound: PrActingRead = {
          userId: null,
          login: null,
          label: null,
          color: null,
          revision: defaultAccount.revision(),
          notice: null,
          choices: [],
        };
        return sendJson(res, 200, actingWithKeys(host, ref, unbound));
      }
      stamp(acting.ctx.account);
      const actingState = acting.ctx.account.state();
      const payload: PrActingRead = {
        userId: acting.identity.userId,
        login: acting.login,
        label: acting.label,
        color: acting.color,
        revision: acting.ctx.account.revision(),
        notice: acting.notice,
        choices: acting.choices,
        // With nothing to choose between, the answer is as it was before choices existed.
        // A refused write (a newer or unreadable file) reads as no choice.
        ...(acting.choices.length > 0
          ? { remembered: remembered === "refused" ? null : acting.remembered }
          : {}),
        ...(remembered === "refused" || remembered === "failed"
          ? { rememberRefused: true as const }
          : {}),
        ...(acting.needsAuthorising.length > 0
          ? { needsAuthorising: acting.needsAuthorising }
          : {}),
        // The tab's own copy, never the account's `error` (the sign-in screen's, which names
        // no identity and points at options only that screen has).
        ...(keychainRefused(acting.ctx)
          ? {
              keychainRefused: keychainRefusalWarning([acting.login], {
                again: actingState.kind === "signed-out" && actingState.refusedAgain === true,
              }),
            }
          : {}),
      };
      return sendJson(res, 200, actingWithKeys(host, ref, payload));
    },
  };

  /**
   * What `session` is read through for several requests that are one reading: all of them go out
   * as who the account is now, for whom `served` has just let it be read. Once it is somebody
   * else, the next one is refused, and a page of artifacts that comes after that is not kept.
   */
  const pinnedOperationsOf = async (
    session: GitHubSession,
    served: () => Promise<unknown>,
  ): Promise<ChangeOperations> => {
    const { github, account: by } = ctxOf(session);
    const generation = by.generation();
    const lease = await github.lease();
    // The account may have become another while the lease was waited for, which is then theirs.
    if (lease.generation !== generation) throw new AccountChangedError();
    await served();
    const ops = changeOperationsOf(session, github.withLease(lease), hostCapabilities());
    return {
      ...ops,
      artifactsPage: async (...asked) => {
        const page = await ops.artifactsPage(...asked);
        if (!by.isCurrent(lease)) throw new AccountChangedError();
        return page;
      },
    };
  };
  // Other pull requests of a stack, as a model reads them: a file at a time, in parts.
  const stackedChanges = createCache<string, StackedChange>(
    {
      name: "stackedChanges",
      invalidation: { on: "shared" },
      okTtlMs: 60_000,
      failureTtlMs: 0,
      maxEntries: 20,
    },
    { account, scope: engineScope },
    (key) => key,
  );
  /**
   * The stack PR `ref` is in, as GitHub said no longer than `mostMs` ago; null when it is in none.
   * Throws when that is not known: it says what else may be read for a conversation about `ref`.
   */
  const stackOf = async (ref: PrRef, mostMs: number): Promise<PrStackRead | null> => {
    const known = (): PrStackRead | null | undefined => {
      const record = poller.identityRecord(ref);
      if (record === null || "inaccessible" in record.value) return undefined;
      const isOld = Date.now() - record.observedAt > mostMs || isIdentityStale(poller, ref);
      return isOld ? undefined : record.value.stack;
    };
    if (known() === undefined) await poller.identityTier.ensure([ref], "refresh");
    const stack = known();
    if (stack === undefined) throw new Error("which stack the pull request is in is not known");
    return stack;
  };
  /** What a model is told of the stack `ref` is in, read as `served` has it. */
  const aboutStack = (
    ref: PrRef,
    served: () => Promise<{ session: GitHubSession }>,
  ): NonNullable<AboutChange["stack"]> => ({
    list: async () => {
      await served();
      const stack = await stackOf(ref, STACK_LISTED_MS);
      const layers = stack?.layers ?? [];
      return {
        entries: layers.map(({ number, title, state, isDraft }) => ({
          number,
          title,
          state,
          isDraft,
          isThis: number === ref.number,
        })),
        hasMore: (stack?.size ?? 0) > layers.length,
      };
    },
    read: async (number, signal) => {
      const isInStack = async (): Promise<boolean> => {
        const stack = await stackOf(ref, STACK_READ_MS);
        return number !== ref.number && (stack?.layers ?? []).some((one) => one.number === number);
      };
      for (;;) {
        await served();
        if (!(await isInStack())) return null;
        const { session } = await served();
        const load = async () => {
          const change = await pinnedOperationsOf(session, served);
          return { kind: "ok" as const, value: await change.stackedChange(number, signal) };
        };
        const key = legacyKeyOfSlug(session.repo, number);
        try {
          const { value } = await stackedChanges.get(key, load, {
            account: ctxOf(session).account,
          });
          // It may have been taken out while it was read.
          return (await isInStack()) ? value : null;
        } catch (error) {
          // Whoever asked for it first was stopped, and this one was not: it asks itself, if it
          // still may.
          if (!(error instanceof GitHubAbortError) || signal.aborted) throw error;
        }
      }
    },
  });
  /** A PR's conversations: those its account had, reached through its binding as it stands, `live`. */
  const prConversationOwner = (ref: PrRef, live: BindingIncarnation): ConversationOwner => {
    const id = changeOnHost(ref);
    const stands = (): boolean => bindings.incarnationOf(ref)?.incarnation === live.incarnation;
    const served = async () => {
      if (!stands()) throw new AccountChangedError();
      const entry = sessions.peekEntry(ref);
      if (entry === undefined) throw new Error("the pull request is not open");
      return entry;
    };
    const source = async (): Promise<AboutSource> => {
      const entry = await served();
      const { session } = entry;
      return {
        id,
        session,
        review: async () => {
          if (entry.reviewPayload && !entry.reviewPayloadStale) return entry.reviewPayload;
          const before = entry.reviewPayload;
          try {
            const payload = await updateReviewPayload(entry, ref, true);
            // Nothing at all is not an answer.
            if (payload.offline && !before) throw new OfflineError();
            return payload;
          } catch (error) {
            // What was read before is still what was said, and what the page shows.
            if (!before || isAccountError(error)) throw error;
            return before;
          }
        },
        artifactRead: async (commit) => ({
          ...artifactReadOf({ id, session }, commit),
          ops: await pinnedOperationsOf(session, served),
        }),
      };
    };
    return {
      saved: { change: locatorOf(id), account: live.identity.userId },
      stands,
      hold: () => bindings.hold(ref),
      about: conversations.about(hostCapabilities(), source, aboutStack(ref, served)),
    };
  };
  /** The conversations a PR's request reaches; one that changes something is admitted strictly. */
  const admitConversation = ({ req, ref, scopedRead }: GitHubRequest): ConversationOwner => {
    if (scopedRead === null) throw new BindingGoneError();
    if (req.method !== "GET") requireNamedBinding(req, host, scopedRead);
    return prConversationOwner(ref, scopedRead);
  };

  /** The routes a GitHub PR is served through GitHub's own path. */
  const githubHandlers: GitHubHandlers = {
    ...githubAiHandlers(
      conversations.handlers,
      githubHost,
      ({ ref }) => changeOnHost(ref),
      admitConversation,
    ),

    "GET review/ops/:id": {
      direct: async ({ res, url, ref, params }) => {
        return sendJson(
          res,
          200,
          operations.status(
            owners.getChange(changeOnHost(ref)),
            changeKey(changeOnHost(ref)),
            decodeURIComponent(params[1] ?? ""),
            url.searchParams.get("epoch"),
          ),
        );
      },
    },

    // The URLs a PR's assets are read through, minted for the binding the content was read
    // under: refused once that binding has ended, so content read as one identity is never read
    // as another's.
    "POST asset-urls": {
      direct: async ({ req, res, url, ref, body, served, scopedRead }) => {
        const asked = asAssetUrlsBody(body);
        const live = served();
        if (scopedRead?.incarnation !== asked.incarnation) throw new BindingGoneError();
        const prefix = url.pathname.slice(0, -"asset-urls".length);
        const servedHost = live.account.host().host;
        const mintUrl = (target: string): string =>
          `${prefix}asset/${assetTokens.mint({
            url: target,
            change: legacyKey(ref),
            incarnation: asked.incarnation,
          })}`;
        const urls = asked.urls.map((text) =>
          classifyAssetUrl(text, req.headers.host, (target) =>
            assetEntry(target, servedHost) ? mintUrl(target.toString()) : null,
          ),
        );
        // Published content's held images go through GitHub's camo, when GitHub signs one for
        // exactly that href; unpublished content's are never sent to GitHub. Camo is github.com's:
        // another host's account is never asked.
        const camoHrefs = new Map<number, string>();
        if (asked.source === "published" && servedHost === "github.com") {
          urls.forEach((judged, at) => {
            if (judged.kind !== "held") return;
            const href = camoEligibleHref(new URL(asked.urls[at]!));
            if (href !== null) camoHrefs.set(at, href);
          });
        }
        if (camoHrefs.size > 0) {
          const camo = await camoResolverOf(live).resolve([...camoHrefs.values()]);
          for (const [at, href] of camoHrefs) {
            const camoUrl = camo.get(href);
            if (camoUrl === undefined) continue;
            if (assetEntry(new URL(camoUrl), host)?.sendToken !== false) continue;
            urls[at] = { kind: "minted", url: mintUrl(camoUrl) };
          }
        }
        return sendJson<AssetUrlsPayload>(res, 200, { urls });
      },
    },

    // An asset read through a minted URL: only for the PR and binding incarnation it names,
    // checked at entry and again right before its bytes; never stored (`no-store`), so every
    // reuse asks again.
    "GET asset/:token": {
      direct: async ({ res, ref, params, served, scopedRead, answerAsset }) => {
        const named = assetTokens.redeem(params[1] ?? "");
        if (named === null || named.change !== legacyKey(ref)) {
          return sendJson(res, 404, { error: "no such asset" });
        }
        if (scopedRead?.incarnation !== named.incarnation) throw new BindingGoneError();
        return await answerAsset(new URL(named.url), served().account, SCOPED_BYTES_CACHE);
      },
    },

    // An HTML artifact's frame document, through a token its content read minted: only for the
    // change and binding incarnation it names, and only while the store holds its version.
    "GET artifact-frame/:token": {
      direct: async ({ res, ref, params, scopedRead }) => {
        const named = frameTokens.redeem(params[1] ?? "");
        const change = changeKey(changeOnHost(ref));
        if (named === null || named.change !== change) {
          return sendJson(res, 404, { error: "no such artifact preview" });
        }
        if (scopedRead?.incarnation !== named.incarnation) throw new BindingGoneError();
        answerArtifactFrame(res, change, named);
      },
    },

    // A repo read of the change's own repository, in its session's clone.
    "GET repo/:owner/:repo/*": repoRoute,
    "POST repo/:owner/:repo/*": repoRoute,

    "GET user/:login": {
      direct: async ({ res, params, served }) => {
        const login = loginOfSegment(params[1] ?? "");
        const profile = await profileReadAs(served())(login);
        const { status, body: answer } = profileAnswer(login, profile);
        return sendJson(res, status, answer);
      },
    },

    "PATCH notes/:id": noteRoute,
    "DELETE notes/:id": noteRoute,

    "GET line-history": {
      direct: async ({ res, url, ref, body, openSession, snapshot }) =>
        await lineHistoryRoute(
          res,
          url,
          body,
          changeOnHost(ref),
          githubRouteChange(await openSession(), ref, githubHost),
          snapshot,
        ),
    },

    "GET raw": {
      direct: async ({ res, url, ref, body, checkRawIncarnation, openSession, snapshot }) => {
        checkRawIncarnation();
        const entry = await openSession();
        // The session serving the PR once its bytes are read, or as its read failed.
        const serving = (): string | undefined => sessions.peekEntry(ref)?.session?.snapshotId;
        requireSnapshot(snapshot, () => entry.session.snapshotId);
        try {
          const path = requireRepoPath(url.searchParams.get("path"));
          await prepareScopes(changeOnHost(ref), entry.session, url, body, "GET raw");
          const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
          const buf = await git.rawBlob(rev, path, entry.session.dir);
          checkRawIncarnation();
          requireSnapshot(snapshot, serving);
          if (buf === null) {
            return sendJson(res, 404, { error: `file not found at ${rev}: ${path}` });
          }
          const contentType = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
          sendUntrustedBytes(res, buf, contentType, SCOPED_BYTES_CACHE, posix.basename(path));
          return;
        } catch (error) {
          requireSnapshot(snapshot, serving);
          throw error;
        }
      },
    },

    "GET acting": actingRoute,
    "PUT acting": actingRoute,
    "DELETE acting/remembered": actingRoute,

    "POST attachments": {
      direct: async ({ res, ref, body, served, admission }) => {
        const ctx = served();
        if (admission === undefined) throw new AccountChangedError("account changed");
        const file = asAttachmentFileBody(body);
        const repo = `${ref.owner}/${ref.repo}`;
        if (
          !isKnownAttachmentRepo(
            repo,
            sessions.openRefs(),
            store.listSessions(ctx.account.host().host),
          )
        ) {
          throw new BadRequest(`repo is not one of the reviewed pull requests: ${repo}`);
        }
        // ALL validation before the offline guard: a 10MB-over-cap or wrong-type file is a 400
        // whether or not the network is up, and reporting "you're offline" for it sends the
        // user chasing the wrong problem.
        const validated = attachments.validateAttachment(file);
        requireOnline();
        const uploaded: AttachmentPayload = {
          url: await admission.github.uploadUserAttachmentAsync({ repo, ...validated }),
        };
        return sendJson(res, 200, uploaded);
      },
    },

    // The merge read and its acknowledgement need no session or clone: a persisted merge must
    // reach the box even when GitHub (and so a session open) is unavailable (async-merge spec
    // §3.6).
    "GET merge": {
      direct: async ({ res, ref, served }) => {
        // Read as the identity this request resolved, for the whole read: the box carries
        // that viewer's permissions, so a binding that moves meanwhile refuses it.
        const ctx = served();
        return sendJson(
          res,
          200,
          await mergeService.read(ref, {
            reads: ctx.github,
            stillServes: () => bindings.servedBy(ref) === ctx && identities.isLive(ctx),
          }),
        );
      },
    },

    "GET merge/operations": {
      direct: async ({ res, ref }) => sendJson(res, 200, await mergeService.operations(ref)),
    },

    "POST merge/ack": {
      direct: async ({ req, res, ref, body, served }) => {
        const ctx = served();
        const revision = revisionOf(req);
        if (!revision) {
          throw new BadRequest("missing X-Purr-Account header", "account-revision-required");
        }
        checkRevision(ctx.account, revision);
        await mergeService.ack(ref, body);
        res.writeHead(204);
        return void res.end();
      },
    },

    // Never opens the PR's session, which can refresh the viewer's state from GitHub.
    "POST artifacts/search": {
      direct: async ({ res, ref, body }) =>
        sendJson<ArtifactSearchPayload>(
          res,
          200,
          await services.searchHeldArtifacts(changeOnHost(ref), body, requestSignal(res)),
        ),
    },

    "GET session": {
      session: async (entry, ref): Promise<SessionPayload> => {
        const mode = currentWhitespaceMode();
        if (store.legacyLocalDrafts(entry.session.state) && bindings.confirmedForWrites(ref)) {
          await review.migrateLocalDrafts(entry.session);
        }
        const shapes = await review.commitShapes(entry.session);
        await marks.prepareUntilStable(entry.session, () =>
          marks.prefetchLineMaps(
            entry.session,
            [undefined, ...shapes.map((s) => ({ kind: "commit" as const, oid: s.oid }))],
            [],
            mode,
          ),
        );
        const { value, stamp } = await entry.session.ledger.read(async (s) =>
          sessionPayloadOf(
            s,
            (m) => (s === entry.session ? entry.commitViews(m) : review.commitViews(s, m)),
            mode,
          ),
        );
        rememberSessionShapes(entry.session);
        const wired = wire(githubId(ref));
        return {
          ...value,
          ref: wired,
          stamp,
          capabilities: wired.capabilities,
          connection: "github",
          statusPolled: true,
        };
      },
    },

    "GET commit-checks": {
      session: async (entry): Promise<CommitChecksPayload> =>
        review.commitChecksPayload(entry.session, ctxOf(entry.session).account.generation()),
    },

    // Markdown code fences highlighted through the worker pool.
    // Served on GitHub's path with no session: nothing of the PR is read.
    "POST highlight/snippets": {
      direct: async ({ res, body }) => {
        const payload = await repoRead.highlightSnippetsRoute(body, requestSignal(res));
        if (res.headersSent || res.writableEnded) return;
        return sendJson(res, 200, payload);
      },
    },

    "POST reviewed": {
      session: async (entry, ref, url, body, scopes, op): Promise<ReviewedResult> => {
        return settleOperation(op, entry, ledgerReceipt, async () => {
          const { path, commit, reviewed, expectedHead, mode } = asReviewedBody(body);
          const response = await runReviewWrite(entry, ref, {
            scope: commit ?? HEAD_SCOPE,
            expectedHead,
            changes: [],
            files: [{ path, reviewed }],
            mode,
          });
          return reviewedAnswer(response, path, hostCapabilities().reviewedFiles);
        });
      },
    },

    "POST reviewed/bulk": {
      session: async (entry, ref, url, body, scopes, op): Promise<ReviewedBulkResult> => {
        return settleOperation(op, entry, ledgerReceipt, async () => {
          const { paths, commit, reviewed, expectedHead, mode } = asReviewedBulkBody(body);
          const response = await runReviewWrite(entry, ref, {
            scope: commit ?? HEAD_SCOPE,
            expectedHead,
            changes: [],
            files: paths.map((path) => ({ path, reviewed })),
            mode,
          });
          return reviewedBulkAnswer(response, hostCapabilities().reviewedFiles);
        });
      },
    },

    "POST review/undo": {
      session: async (entry, ref, url, body, scopes, op): Promise<UndoResult> => {
        return settleOperation(op, entry, ledgerReceipt, async () => {
          const { transactionId, mode } = asUndoBody(body);
          const { headChanges, ...outcome } = await undoReviewWrite(
            entry.session,
            transactionId,
            mode,
          );
          if (outcome.undone) {
            pushImplicitViewed(entry.session, ref, headChanges);
          }
          return outcome;
        });
      },
    },

    "GET sync-status": {
      session: (entry, ref): SyncStatusPayload =>
        servedAs(entry.session).dispatch.viewedSync.syncStatus(legacyKey(ref)),
    },

    "GET review": {
      session: async (entry, ref, url) => {
        const force = url.searchParams.get("refresh") === "1";
        if (entry.reviewPayload && !force) {
          if (entry.reviewPayloadStale) {
            triggerBackgroundReviewRefresh(entry, ref);
          }
          const key = reviewKey(entry.session);
          const reconciled = reconcilePendingComments(
            entry.reviewPayload,
            key,
            servedAs(entry.session).dispatch.pendingDiscards,
          );
          return {
            ...mergeReviewOutbox(entry, reconciled),
            ...(connectivity.isOnline() ? {} : { offline: true }),
          };
        }
        return updateReviewPayload(entry, ref, true);
      },
    },

    "POST review/comments": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async (attempt) => {
          const session = entry.session;
          // A review-mode comment was refused before the open where the provider has no pending
          // reviews (`COMMENT_BODY_NEEDS`). Normalized once, shared verbatim by the online mutation
          // and the outbox entry — a replayed comment must be the same thread the online path
          // would have opened. A single comment's REST replay needs a commit sha GraphQL's
          // line-anchored addReviewThread never did — captured now, at the same head the diff was
          // shown against when the comment was drafted (or at the anchor commit).
          const { mode, anchorCommit, input } = await preparedComment(
            session,
            asReviewCommentBody(body),
          );
          if (anchorCommit !== null && mode === "review" && input.subjectType === "LINE") {
            // No outbox for this one: joining a pending review at an earlier
            // commit depends on the viewer's pending review at post time.
            requireOnline();
            await addReviewCommentAtCommit(session, anchorCommit, input, gh!);
            return acknowledgeAndReadReview(entry, ref, lease!);
          }
          if (!connectivity.isOnline()) {
            requireCurrent(entry, lease!);
            return acceptIntoOutbox(entry, ref, { kind: "comment", comment: input });
          }
          try {
            if (mode === "single") {
              // Wrapped, unlike the `review` branch below, because THIS one publishes:
              // a single comment is a real, immediately-visible REST comment that bumps
              // the PR's `updatedAt`, so without the window a poll tick logs the user's
              // own comment as upstream activity. The pending-review branch is
              // deliberately left unwrapped — a pending review is private to its author
              // and does not bump `updatedAt`, so wrapping it would only swallow
              // genuine upstream events that happened to land during the post.
              await withOwnMutation(ref, async () => {
                await postSingleComment(() =>
                  changeOperationsOf(session, gh!, hostCapabilities()).postComment(
                    anchorCommit ?? session.pr.head,
                    input,
                  ),
                );
                await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
              });
              // GitHub records a single comment as a submitted review of its own,
              // so it may now be the viewer's last review.
              await reviewPublished(ref, session);
            } else {
              await addPendingReviewComment(
                session.repo,
                session.pr.number,
                changeOperationsOf(session, gh!, hostCapabilities()),
                input,
                gh!.account,
              );
            }
          } catch (error) {
            // Only a write proven unsent before dispatch goes into the outbox.
            if (
              (attempt.phase === "not-started" || attempt.phase === "not-sent") &&
              isNetworkError(error)
            ) {
              requireCurrent(entry, lease!);
              return acceptIntoOutbox(entry, ref, { kind: "comment", comment: input });
            }
            throw error;
          }
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "PATCH review/comments": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          const { id, body: text, base } = asCommentEditBody(body);
          // A local (unsynced) comment's edit is an outbox write — no GitHub
          // round-trip, so it works offline AND online (a kept syncError entry).
          if (outbox.isLocalId(id)) {
            return editLocalComment(entry, ref, lease!, id, { kind: "edit", body: text, base });
          }
          requireOnline();
          const change = changeOperationsOf(session, gh!, hostCapabilities());
          await refuseStaleGithubComment(entry, ref, change, "review-comment", id, base);
          // Works on pending AND published comments (verified live) — GitHub
          // itself rejects edits the viewer isn't allowed, and that rejection is
          // surfaced as the error response; purr can't know the viewer better
          // than gh's own auth does. Editing a published comment bumps the PR's
          // `updatedAt` (a pending one doesn't), so acknowledge best-effort.
          await withOwnMutation(ref, async () => {
            await change.editComment(id, text);
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "DELETE review/comments": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          const { id } = asCommentDeleteBody(body);
          // Deleting a local comment (a stuck syncError entry included) just
          // removes it from the outbox — it never existed on GitHub.
          if (outbox.isLocalId(id)) {
            return editLocalComment(entry, ref, lease!, id, { kind: "delete" });
          }
          requireOnline();
          await withOwnMutation(ref, async () => {
            await changeOperationsOf(session, gh!, hostCapabilities()).deleteComment(id);
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "POST review/replies": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async (attempt) => {
          const { threadId, body: text } = asThreadReplyBody(body);
          // A local thread has no GitHub node id to anchor a reply to until its
          // own replay lands — replaying a reply before/without its thread would
          // be undispatchable, so this is refused rather than queued.
          if (outbox.isLocalId(threadId)) {
            throw new BadRequest("this comment hasn't synced to GitHub yet — reply once it has");
          }
          if (!connectivity.isOnline()) {
            requireCurrent(entry, lease!);
            return acceptIntoOutbox(entry, ref, { kind: "reply", threadId, body: text });
          }
          return withOwnMutation(ref, async () => {
            try {
              // GitHub's semantics: joins the pending review when one exists,
              // posts immediately otherwise. Either way, acknowledging afterward
              // is safe — joining a pending review never bumps `updatedAt`, so
              // the refetch below just observes the same value it already
              // tracked.
              await changeOperationsOf(entry.session, gh!, hostCapabilities()).reply(
                threadId,
                text,
              );
            } catch (error) {
              if (
                (attempt.phase === "not-started" || attempt.phase === "not-sent") &&
                isNetworkError(error)
              ) {
                requireCurrent(entry, lease!);
                return acceptIntoOutbox(entry, ref, { kind: "reply", threadId, body: text });
              }
              throw error;
            }
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(entry.session) });
            const payload = await acknowledgeAndReadReview(entry, ref, lease!);
            // Posted immediately (no pending review to join), a reply is a
            // submitted review of its own on GitHub: it may now be the viewer's last.
            if (!payload.pending) await reviewPublished(ref, entry.session);
            return payload;
          });
        }),
    },

    "POST review/resolve": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          requireOnline();
          await withOwnMutation(ref, async () => {
            await changeOperationsOf(entry.session, gh!, hostCapabilities()).resolveThread(
              asThreadBody(body).threadId,
            );
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(entry.session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "POST review/unresolve": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          requireOnline();
          await withOwnMutation(ref, async () => {
            await changeOperationsOf(entry.session, gh!, hostCapabilities()).unresolveThread(
              asThreadBody(body).threadId,
            );
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(entry.session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "POST review/reactions": {
      session: async (entry, ref, url, body, _scopes, op, req, gh) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          requireOnline();
          const { subjectId, content, remove } = asReactionBody(body);
          // The own-mutation window is needed because a reaction bumps the
          // PR's `updatedAt`, so a poll tick landing while this call is in flight diffs
          // it as upstream drift and logs an `activity` event: a tab dot, a feed line and
          // a TabCard row for the user's own thumbs-up.
          await withOwnMutation(ref, async () => {
            await changeOperationsOf(entry.session, gh!, hostCapabilities()).react(
              subjectId,
              content,
              !remove,
            );
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(entry.session) });
          });
          const receipt = {
            committed: entry.session.ledger.revision,
            ack: acknowledgeReviewWrite(entry, ref),
          };
          return { ok: true, receipt };
        }),
    },

    "POST review/body": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          requireOnline();
          const text = asReviewBodyBody(body).body ?? "";
          const change = changeOperationsOf(session, gh!, hostCapabilities());
          const setBody = async (pending: { id: string; body: string }): Promise<void> => {
            if (pending.body === text) return;
            try {
              await change.setReviewBody(pending.id, text);
            } catch (error) {
              // Persistence here is best-effort: the submit route passes the body along anyway.
              if (!(error instanceof ReviewBodyRefusedError)) throw error;
            }
          };
          // Creating WITH the body is the only way it stays editable (GitHub
          // refuses body edits on reviews created without one); an empty body
          // creates nothing.
          const pending = await getOrCreatePendingReview(
            session.repo,
            session.pr.number,
            change,
            text ? () => change.startReview({ body: text }) : null,
            gh!.account,
          );
          if (!pending.created && pending.id !== null) {
            await setBody({ id: pending.id, body: pending.body });
          }
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "POST review/submit": {
      session: async (
        entry,
        ref,
        url,
        body,
        _scopes,
        op,
        req,
        gh,
        _lease,
        opts,
      ): Promise<SubmitResult> =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const { session } = entry;
          requireOnline();
          const { event, body: text } = asSubmitBody(body);
          const change = changeOperationsOf(session, gh!, hostCapabilities());
          let viewer = session.viewerLogin;
          let blocked = eventBlockedReason(
            viewer,
            session.pr.author?.login,
            event,
            session.pr.author?.isBot,
          );
          if (blocked !== null) {
            // If session.viewerLogin was carried from an earlier lookup, re-check
            // live viewer login in case of `gh auth switch` before refusing with 400.
            // As the session's own identity: the default's cached login for the default's
            // session, a pinned identity's own (who acts on the change through `gh`) for a session
            // bound to it, so the default's login is never written into another identity's session.
            try {
              const liveViewer =
                opts?.served === undefined || opts.served.kind === "default"
                  ? await viewerLogin()
                  : await change.viewer();
              if (liveViewer !== null && liveViewer !== viewer) {
                await publishOn(session, () => {
                  session.viewerLogin = liveViewer;
                });
                viewer = liveViewer;
                blocked = eventBlockedReason(
                  viewer,
                  session.pr.author?.login,
                  event,
                  session.pr.author?.isBot,
                );
              }
            } catch {
              // ignore lookup error, stick with original blocked verdict
            }
          }
          if (blocked !== null) throw new BadRequest(blocked);
          // Submitting with no pending review (e.g. a plain Approve) still goes
          // through a pending review — created and submitted in one request.
          // Starting it is not submitting it: its mutation is settled apart, so
          // this write's outcome is the submit's alone.
          const reviewId = await runWithMutationAttempt(createMutationAttempt(), () =>
            ensurePendingReview(session.repo, session.pr.number, change, gh!.account),
          );
          const result = await withOwnMutation(ref, async () => {
            const submitted = await change
              .submitReview(reviewId, event, text)
              .catch((error: unknown) => {
                if (error instanceof EmptyReviewError) throw new BadRequest(error.message);
                throw error;
              });
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
            return submitted;
          });
          // The review just submitted IS now the viewer's last one, so the
          // "since my review" anchor is stale the moment this returns. Re-resolve
          // it here (best-effort inside `attachLastReview`) rather than leaving
          // the rail entry pointing at the previous review until the next refresh.
          await reviewPublished(ref, session);
          return {
            state: result.state,
            ...(result.url === undefined ? {} : { url: result.url }),
            receipt: {
              committed: entry.session.ledger.revision,
              ack: acknowledgeReviewWrite(entry, ref),
            },
          };
        }),
    },

    "DELETE review": {
      session: async (entry, ref, _url, _body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          requireOnline();
          const change = changeOperationsOf(session, gh!, hostCapabilities());
          const pending = await change.pendingReview();
          if (pending) await change.discardReview(pending.id);
          // Record OUR OWN discard so the immediate reconcile below (and only
          // it, within PENDING_DISCARD_WINDOW_MS) strips the discarded review's
          // comments if they linger in reviewThreads for a beat (read-after-
          // write lag, observed live) — without this evidence, a later plain GET
          // racing another client's pending review must not strip anything.
          recordPendingDiscard(reviewKey(session), servedAs(session).dispatch.pendingDiscards);
          return acknowledgeAndReadReview(entry, ref, lease!, true);
        }),
    },

    "POST review/conversation": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async (attempt) => {
          const session = entry.session;
          const { body: text } = asConversationBody(body);
          if (!connectivity.isOnline()) {
            requireCurrent(entry, lease!);
            return acceptIntoOutbox(entry, ref, { kind: "conversation", body: text });
          }
          return withOwnMutation(ref, async () => {
            try {
              await changeOperationsOf(session, gh!, hostCapabilities()).postConversationComment(
                text,
              );
            } catch (error) {
              if (
                (attempt.phase === "not-started" || attempt.phase === "not-sent") &&
                isNetworkError(error)
              ) {
                requireCurrent(entry, lease!);
                return acceptIntoOutbox(entry, ref, { kind: "conversation", body: text });
              }
              throw error;
            }
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
            return acknowledgeAndReadReview(entry, ref, lease!);
          });
        }),
    },

    "PATCH review/conversation": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          const { id, body: text, base } = asCommentEditBody(body);
          // Local (unsynced) conversation comments edit in the outbox, same as
          // local review comments do in PATCH review/comments above.
          if (outbox.isLocalId(id)) {
            return editLocalComment(entry, ref, lease!, id, { kind: "edit", body: text, base });
          }
          requireOnline();
          const change = changeOperationsOf(session, gh!, hostCapabilities());
          await refuseStaleGithubComment(entry, ref, change, "conversation", id, base);
          // Same trust model as PATCH review/comments: GitHub enforces who may
          // edit (mirrored client-side by `viewerCanUpdate`); its rejection is
          // the error surface.
          await withOwnMutation(ref, async () => {
            await change.editConversationComment(id, text);
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "DELETE review/conversation": {
      session: async (entry, ref, url, body, _scopes, op, req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const session = entry.session;
          const { id } = asCommentDeleteBody(body);
          if (outbox.isLocalId(id)) {
            return editLocalComment(entry, ref, lease!, id, { kind: "delete" });
          }
          requireOnline();
          await withOwnMutation(ref, async () => {
            await changeOperationsOf(session, gh!, hostCapabilities()).deleteConversationComment(
              id,
            );
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "PATCH review/reviews": {
      session: async (entry, ref, _url, body, _scopes, op, _req, gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          const { id, body: text, base } = asCommentEditBody(body);
          requireOnline();
          const change = changeOperationsOf(entry.session, gh!, hostCapabilities());
          await refuseStaleGithubComment(entry, ref, change, "review", id, base);
          await withOwnMutation(ref, async () => {
            await change.setReviewBody(id, text);
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(entry.session) });
          });
          return acknowledgeAndReadReview(entry, ref, lease!);
        }),
    },

    "POST outbox/adopt": {
      session: async (entry, ref, _url, body, _scopes, op, req, _gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          requireCurrent(entry, lease!);
          // Adopted entries become the session identity's: the one this write was admitted as.
          const { account: ownerAccount } = ctxOf(entry.session);
          const curState = ownerAccount.state();
          if (curState.kind !== "signed-in") {
            throw new AccountNotWritableError("account is not writable");
          }
          const currentPrincipal = curState.principal;
          const { entryIds } = asEntryIdsBody(body);
          const adopted = outbox.adoptEntries(
            outboxChangeOf(entry.session),
            entryIds,
            { ...currentPrincipal, host: ownerAccount.host().host },
            hostStateDir(entry.session),
          );
          if (adopted === "foreign") {
            throw new OutboxConflictError("cannot adopt entries that already have an owner");
          }
          replayUnawaited(() => runReplayFor(ctxOf(entry.session)));
          return answerOutboxWrite(entry, ref, acknowledgeOutboxChange(entry, ref, true));
        }),
    },

    // Settled at the durable removal, by its own disposition: committed, never queued, whatever
    // the review read after it answers. The read is best-effort, the outbox merged offline.
    // The batch is one removal: checked whole first, so a refusal removes nothing, and persisted
    // once, so its answer, a repeat send and its lookup carry the one receipt it recorded.
    "POST outbox/discard": {
      session: async (entry, ref, _url, body, _scopes, op, req, _gh, lease) => {
        const receipt = await settleOperation(
          op,
          entry,
          (recorded: WriteReceipt) => recorded,
          async () => {
            requireCurrent(entry, lease!);
            const { entryIds } = asEntryIdsBody(body);
            outbox.removeEntries(
              outboxChangeOf(entry.session),
              entryIds,
              hostStateDir(entry.session),
            );
            return acknowledgeOutboxChange(entry, ref, false);
          },
        );
        return answerOutboxWrite(entry, ref, receipt);
      },
    },

    "POST outbox/requeue": {
      session: async (entry, ref, _url, body, _scopes, op, _req, _gh, lease) =>
        settleOperation(op, entry, carriedReceipt, async () => {
          requireCurrent(entry, lease!);
          const { entryIds } = asEntryIdsBody(body);
          const requeued = outbox.requeueEntries(
            outboxChangeOf(entry.session),
            entryIds,
            hostStateDir(entry.session),
            lease!.principal,
          );
          if (!requeued) throw new BadRequest("no matching outbox entries to requeue");
          replayUnawaited(() =>
            runReplayFor(ctxOf(entry.session), {
              repo: entry.session.repo,
              number: entry.session.pr.number,
            }),
          );
          return answerOutboxWrite(entry, ref, acknowledgeOutboxChange(entry, ref, true));
        }),
    },

    "GET review/description": {
      session: async ({ session }, ref): Promise<DescriptionPayload> => {
        requireOnline();
        const ctx = ctxOf(session);
        const generation = ctx.account.generation();
        const revision = session.ledger.revision;
        const body = await changeOperationsOf(
          session,
          ctx.github,
          hostCapabilities(),
        ).description();
        const stamp = await adoptDescription(session, ref, body, generation, revision);
        return { body, stamp };
      },
    },

    // The conflict check is best-effort: reading the current body and writing
    // the new one are separate GitHub requests, so an edit landing between
    // them (or two purr windows saving concurrently from the same base) can
    // still be overwritten. The check protects against an editor that started
    // from a stale body.
    "PATCH review/description": {
      session: async (
        entry,
        ref,
        url,
        body,
        _scopes,
        op,
        req,
        gh,
      ): Promise<DescriptionPatchResult> =>
        settleOperation(
          op,
          entry,
          () => ({ committed: entry.session.ledger.revision }),
          async () => {
            const { session } = entry;
            const { body: text, base } = asDescriptionBody(body);
            // The generation adoptDescription compares against: the session identity's.
            const generation = ctxOf(session).account.generation();
            requireOnline();
            const change = changeOperationsOf(session, gh!, hostCapabilities());
            const current = await change.description();
            if (
              base !== undefined &&
              normalizeLineEndings(current) !== normalizeLineEndings(base)
            ) {
              const stamp = await adoptDescription(session, ref, current, generation);
              throw new DescriptionConflictError(current, stamp);
            }
            const stamp = await withOwnMutation(ref, async () => {
              await change.setDescription(text);
              const adoptedStamp = await adoptDescription(session, ref, text, generation);
              await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
              return adoptedStamp;
            });
            return { ok: true, body: text, stamp };
          },
        ),
    },

    "POST refresh": {
      session: async (entry, ref, _url, _body, _scopes, _op, _req, _gh, _lease, opts) => {
        const mode = currentWhitespaceMode();
        if (!opts?.served) throw new AccountChangedError("account changed");
        const refreshed = opts.rebuilt ? entry : await rebuildForRefresh(ref, opts.served);
        eventBroker.publishSnapshotChanged(changeOnHost(ref), {
          snapshotId: refreshed.session.snapshotId,
        });
        seedFingerprints(ref, refreshed.session);
        startCarryOver(ref, refreshed.session);
        if (useSessionCache) {
          const { account: ctxAccount } = ctxOf(refreshed.session);
          sessionCache.invalidateReviewPayload(
            ref,
            ctxAccount.host().host,
            { ...sessionCache.defaultSessionCacheDeps, account: ctxAccount },
            cacheWriteContext(ctxAccount, Boolean(refreshed.viewerStale), youLogins()),
          );
        }
        moveService.clearCache(refreshed.session.dir);
        // Rebuilding the session is the explicit "I've seen the changes" signal
        // — reset the poller's baseline to it so the badge clears immediately,
        // not on whatever the next 30s status poll happens to see. Also mark the
        // identity record stale so the follow-up `POST /api/lists/identity` fetches
        // fresh stack membership (e.g. a PR newly added to a Stack).
        poller.track(ref, statusBaseline(refreshed.session));
        poller.identityTier.invalidate(ref);
        // If a Viewed batch was stale-dropped (the PR moved past the old
        // session's head before its verdicts could be pushed), the rebuild is
        // the moment GitHub can converge: one full reconciliation against the
        // NEW head, fired off unawaited and failure-tolerant (a failure keeps
        // the flag, so the next refresh owes it again). Refreshes with no
        // stale-skip owed skip this entirely — it is not a per-refresh sync.
        const { ctx: servedCtx, dispatch: served } = servedAs(refreshed.session);
        void served.viewedSync.reconcileAfterRefresh(legacyKey(ref), () =>
          review.syncViewed(
            refreshed.session,
            {
              github: servedCtx.github,
              connectivity,
              viewedSync: served.viewedSync,
              baseChangeDeps: served.baseChangeDeps,
              youLogins,
              capabilities: hostCapabilities(),
            },
            { waitForConfirmation: true },
          ),
        );
        const refreshedShapes = await review.commitShapes(refreshed.session);
        await marks.prepareUntilStable(refreshed.session, () =>
          marks.prefetchLineMaps(
            refreshed.session,
            [undefined, ...refreshedShapes.map((s) => ({ kind: "commit" as const, oid: s.oid }))],
            [],
            mode,
          ),
        );
        const { value, stamp } = await refreshed.session.ledger.read(async (s) =>
          sessionPayloadOf(
            s,
            (m) => (s === refreshed.session ? refreshed.commitViews(m) : review.commitViews(s, m)),
            mode,
          ),
        );
        const checks = checksOf(refreshed.session, ref);
        const wired = wire(githubId(ref));
        return {
          ...value,
          ref: wired,
          stamp,
          capabilities: wired.capabilities,
          connection: "github",
          statusPolled: true,
          ...(checks.stamp ? { refreshedChecks: checks } : {}),
        };
      },
    },

    "GET status": {
      session: async (entry, ref): Promise<PrStatusPayload> => {
        // The first answer after an open waits on the poller's first check: the
        // session (and so the baseline) may be a snapshot restored from disk.
        await poller.settled(ref);
        return poller.status(ref);
      },
    },

    /**
     * The header's CI-checks chip and reviewer strip, refreshed by the SAME
     * poll loop `GET status` reads from — never a second poller. Served
     * from the poller's last observation (empty rollup/no reviewers for an
     * untracked ref), so this never itself makes a `gh` call.
     */
    "GET checks": {
      session: (entry, ref): PrChecksPayload => checksOf(entry.session, ref),
    },

    /**
     * CI check annotations as evidence for a view (scope).
     * Served from memory while the completed-checks fingerprint is unchanged;
     * fetches from GitHub via GraphQL when completed runs change.
     */
    "GET annotations": {
      session: async ({ session }, ref, url, body, scopes): Promise<CheckAnnotationsPayload> => {
        const scope = scopes.raw["query.scope"] ?? "head";
        const R = scopeFor(session, scopes, "query.scope").right;

        // One commit's own check runs and annotations, cached against the rollup
        // that describes that very commit (see `annotationRollupFor`).
        const { account: ctxAccount } = ctxOf(session);
        const commitAnnotations = (commit: string) => {
          const gen = ctxAccount.generation();
          const sessionKey = legacyKey(ref);
          const checks = checksForCommit(ref, session, commit);
          const fingerprint = computeCompletedRunsFingerprint(checks);
          return annotationsCache.getAnnotations({
            sessionKey,
            commit,
            checks,
            stillCurrent: () => {
              if (ctxAccount.generation() !== gen) return false;
              const current = sessions.peek ? sessions.peek(ref) : session;
              if (!current) return false;
              return (
                computeCompletedRunsFingerprint(checksForCommit(ref, current, commit)) ===
                fingerprint
              );
            },
            onSettled: () =>
              eventBroker.publishCheckAnnotationsUpdated(changeOnHost(ref), {
                commit,
              }),
            fetcher: () => {
              requireOnline();
              return fetchCommitAnnotations(session, commit);
            },
            account: ctxAccount,
          });
        };

        // Independent cache entries: a cold commit view fetches both at once.
        const [headPayload, rPayload] =
          R === session.head
            ? await commitAnnotations(session.head).then((payload) => [payload, payload] as const)
            : await Promise.all([commitAnnotations(session.head), commitAnnotations(R)]);

        const items = selectAnnotationEvidence(headPayload, rPayload, R, session.head);

        return {
          scope,
          view: R,
          head: session.head,
          items,
          runs: rPayload.runs,
          truncated: rPayload.truncated,
          loading: Boolean(headPayload.loading || rPayload.loading),
        };
      },
    },

    /**
     * Merges the PR — the gate chain of §4.2, in exactly this order, each step
     * with its own test in `test/mergeRoute.gates.test.ts` (steps 1–5) and
     * `test/mergeRoute.mutation.test.ts` (the mutation):
     *
     *   1. 400  malformed body (`asMergeBody`), before connectivity
     *   2. 403  the `PURR_NO_MERGE` kill switch
     *   3. 503  `requireOnline`
     *   4. one FRESH box read, then
     *      409 `not_mergeable`      gate refuses (§3.7)
     *      409 `method_not_allowed` the repo no longer allows this method
     *      409 `merge_queue`        the base merges through a queue
     *   5. 409 `head_moved`         `expectedHeadOid` ≠ the fresh read's head
     *   6. the mutation, inside the own-mutation window
     *   7. 200 with the poller's now-merged checks
     *
     * Step 4 costs one extra GraphQL call per merge, deliberately. GitHub's API
     * silently BYPASSES branch protection for admins, so a `BLOCKED` PR would
     * merge for an admin who clicked a button purr had disabled only in CSS —
     * the refusal has to be evaluated server-side, against a fresh observation,
     * or it is not a gate at all (§3.7).
     *
     * Step 5 uses THAT read's head rather than the poller's, which can be up to
     * a poll interval stale. It is a pre-check, not the guarantee: GitHub's own
     * atomic `expectedHeadOid` enforcement is the guarantee, and it maps to the
     * same `head_moved` code, so the client's recovery is identical either way.
     *
     * A merge is NEVER outboxed. The outbox is for comments; an irreversible,
     * publicly visible action replayed at reconnect — against a head the user
     * has not seen since — is precisely what §1.6 rejected auto-merge for.
     */
    "POST merge": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<MergeResultPayload> => {
        // An enqueue was refused before the open where the provider has no merge queues.
        return mergeService.startMerge(session, ref, body, { gh: gh! });
      },
    },

    /**
     * The post-merge **Delete branch** button (and the retry for a merge whose
     * own deletion failed, or that left the checkbox unchecked). Its own fresh
     * read: the branch may already be gone — deleted by the repo setting, by
     * GitHub's own button, or by a colleague — and re-issuing `deleteRef` for a
     * ref that no longer exists is an error the user would read as a purr bug.
     */
    "POST merge/delete-branch": {
      session: async (
        { session },
        ref,
        _url,
        _body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<DeleteBranchResultPayload> => {
        return mergeService.cancel(session, ref, "delete-branch", { gh: gh! });
      },
    },

    /**
     * Enables auto-merge for the PR — merges automatically once all requirements
     * (status checks, reviews) pass.
     */
    "POST merge/enable-auto": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<EnableAutoMergeResultPayload> => {
        return mergeService.startAutoMerge(session, ref, body, { gh: gh! });
      },
    },

    /**
     * Disables auto-merge for the PR.
     */
    "POST merge/disable-auto": {
      session: async (
        { session },
        ref,
        _url,
        _body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<DisableAutoMergeResultPayload> => {
        return mergeService.cancel(session, ref, "disable-auto", { gh: gh! });
      },
    },

    /**
     * Takes the PR out of its merge queue. A cancellation, like disable-auto:
     * authorisation only, never blocked by a merge in flight or by the PR's
     * start eligibility, and already-out is success (async-merge spec §3.2).
     */
    "POST merge/dequeue": {
      session: async (
        { session },
        ref,
        _url,
        _body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<DequeueResultPayload> => {
        return mergeService.cancel(session, ref, "dequeue", { gh: gh! });
      },
    },

    /**
     * Updates the PR's head branch from its base branch (update-branch design §3).
     * Bounded wait for the new head inside the own-mutation window.
     */
    "POST merge/update-branch": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<UpdateBranchResultPayload> => {
        return mergeService.updateBranch(session, ref, body, { gh: gh! });
      },
    },

    /**
     * Rebases and publishes the unmerged stack in one atomic push.
     */
    "POST merge/rebase-stack": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        req,
        gh,
      ): Promise<RebaseStackResultPayload> => {
        return mergeService.rebaseStack(session, ref, body, { gh: gh! });
      },
    },

    /**
     * Re-requests a review from one login — the one mutation this layer
     * adds; purr otherwise stays review-only (see `github.requestReview`'s
     * doc). Refetches afterward via `acknowledgeOwnUpdate` (which also
     * refreshes checks/reviewers — see its doc) and returns the poller's
     * now-current view, so the strip updates immediately rather than
     * waiting on the next tick.
     */
    "POST review/reviewers/request": {
      session: async (
        { session },
        ref,
        url,
        body,
        _scopes,
        _op,
        req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { login } = asReviewerRequestBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).requestReview(login);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /**
     * Adds a NEW reviewer — the typeahead row in the reviewer popover, as
     * opposed to `.../reviewers/request` above (which re-asks someone who
     * already reviewed). To GitHub's API the two are the same mutation (see
     * `github.requestReview`'s doc); this route exists separately only so the
     * client can key/validate the two UI gestures independently. Reviewers
     * are now a sanctioned mutation alongside re-request (see the design
     * doc's v2.6 addendum) — purr still never merges, relabels, or edits the
     * PR's own description/title.
     */
    "POST review/reviewers": {
      session: async (
        { session },
        ref,
        url,
        body,
        _scopes,
        _op,
        req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { login } = asLoginBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).requestReview(login);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /**
     * Removes a PENDING review request — never a submitted review, which
     * GitHub has no "un-submit" API for (see `github.removeReviewRequest`'s
     * doc for the REST-vs-GraphQL choice, and `ReviewStatusPill.tsx` for why the
     * UI only ever offers this on a still-pending row).
     */
    "DELETE review/reviewers": {
      session: async (
        { session },
        ref,
        url,
        body,
        _scopes,
        _op,
        req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { login } = asLoginBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).withdrawReviewRequest(login);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /** Assigns `login` to the PR — independent of reviewers (see `github.addAssignee`). */
    "POST review/assignees": {
      session: async (
        { session },
        ref,
        url,
        body,
        _scopes,
        _op,
        req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { login } = asLoginBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).assign(login);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /** Marks the PR ready for review (`{ draft: false }`) or converts it to draft (`{ draft: true }`). */
    "POST review/draft": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        _req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { draft } = asDraftBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).setDraft(draft);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /** Closes the PR (`{ action: "close" }`) or reopens it (`{ action: "reopen" }`). */
    "POST review/state": {
      session: async (
        { session },
        ref,
        _url,
        body,
        _scopes,
        _op,
        _req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { action } = asStateBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).setClosed(action === "close");
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    /** Unassigns `login` from the PR. */
    "DELETE review/assignees": {
      session: async (
        { session },
        ref,
        url,
        body,
        _scopes,
        _op,
        req,
        gh,
        lease,
      ): Promise<PrChecksPayload> => {
        const { login } = asLoginBody(body);
        requireOnline();
        let ackStamp!: NonNullable<PrChecksPayload["ackStamp"]>;
        await withOwnMutation(ref, async () => {
          await changeOperationsOf(session, gh!, hostCapabilities()).unassign(login);
          ackStamp = checksWriteStamp(ref, session, lease!);
          await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
        });
        return { ...checksOf(session, ref), ackStamp };
      },
    },

    "GET mentionable": {
      session: ({ session }, ref, url): Promise<MentionablePayload> =>
        mentionable(session, url.searchParams.get("q") ?? ""),
    },

    "POST marks/batch": {
      session: async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
        return settleOperation(op, entry, ledgerReceipt, async () => {
          const batch = asMarkBatchBody(body);
          return await handleMarksBatch(entry, ref, batch);
        });
      },
    },

    "POST marks": {
      session: async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
        return settleOperation(op, entry, ledgerReceipt, async () => {
          return await handleMarksBatch(entry, ref, batchOfMark(asMarkBody(body)));
        });
      },
    },
  };

  /**
   * Serves a GitHub PR's route as the identity the PR is bound to. The request holds the PR's
   * binding until its response ends, and is served as that binding's identity: a scoped read by
   * the binding as it stands, every other route by resolving it (a request naming another
   * identity is refused). A PR write is admitted only as that identity, its operation id
   * registered and its ledger admitted, before its body is read; a session route then runs on
   * the PR's session, opened and admitted until the response ends.
   */
  const serveGitHub = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ref: PrRef,
    { key: routeKey, meta: route, params }: ChangeRouted,
    serve: GitHubServe,
    early: EarlyBody | null,
    state: ChangeRequestState,
    snapshot: RouteSnapshot,
  ): Promise<void> => {
    // The request uses the PR's binding until its response ends: no eviction drops it (or the
    // notice a write must ask about) between the resolve and the route (S4-05).
    const release = bindings.hold(ref);
    if (res.closed || res.destroyed) release();
    else res.on("close", release);
    let unservedError: unknown = null;
    /** A scoped read's binding incarnation, as it stood when the read was admitted. */
    let scopedRead: BindingIncarnation | null = null;
    try {
      // A request naming another identity than its PR's binding is refused here, before
      // leasing or opening; `GET …/acting` is how a tab learns its binding (spec §8.3), and
      // when it names no identity it routes an unbound or fallback PR once (spec §8.1).
      const named = namedIdentityOf(req, host);
      if (route.scopedRead) {
        // A scoped read is served by the PR's binding as it stands: none is resolved for it.
        const live = bindings.incarnationOf(ref);
        if (live === null) throw new BindingGoneError();
        // As for every PR request: one naming another identity than its binding's is refused.
        if (named && named.userId !== live.identity.userId) {
          throw new IdentityChangedError(live.ctx);
        }
        scopedRead = live;
        state.servedCtx = live.ctx;
        stampBinding(res, host, live);
        const stands = (): boolean => bindings.incarnationOf(ref)?.incarnation === live.incarnation;
        // Checked again as its answer goes out, whichever route answers it: no answer, nor
        // any part of a stream, outlives the binding it was read under. Only delivery is
        // held: the requests it makes to GitHub are not pinned to this admission, so one that
        // races an account switch may be sent as the account serving now, as a global
        // route's is; its reply is refused here and never reaches the tab.
        state.scopedGuard = guardScopedRead(res, stands);
      } else {
        const isGetActing = req.method === "GET" && params[0] === "acting";
        const isWrite = req.method !== "GET" && req.method !== "HEAD";
        const via = isGetActing && !named ? routeViaOf(url, host) : undefined;
        state.servedCtx = await bindings.resolve(ref, named, {
          exact: !isGetActing,
          // A GitHub-mutating write (named or not) or any named write on a PR not routed yet
          // routes it first; see `resolve`.
          write: !isWrite ? undefined : route.mutation === "github" ? "content" : "other",
          ...(isGetActing && !named ? { route: via === undefined ? {} : { via } } : {}),
        });
        // Its answer is stamped as a scoped read's is: the binding the content was read under,
        // which minting its asset URLs names.
        const live = bindings.incarnationOf(ref);
        if (live !== null) stampBinding(res, host, live);
      }
      state.stamp(state.servedCtx.account);
      state.servedGeneration = state.servedCtx.account.generation();
    } catch (error) {
      unservedError = error;
      if (error instanceof IdentityChangedError) state.stamp(error.served.account);
    }
    /** The identity this PR request resolved; a route with none never runs (`unservedError`). */
    const servedOrRefused = (): IdentityContext => {
      if (!state.servedCtx) throw new AccountChangedError("account changed");
      return state.servedCtx;
    };
    // Every PR-scoped request opens (or reuses) its session, then reports
    // that access to the poller via `touch` — marking the PR hot and
    // seeding its tracked baseline on a genuinely fresh (never-before-
    // tracked) open, but NEVER resetting an already-tracked PR just
    // because this recomputed-from-the-session baseline happens to differ
    // (see `Poller.touch`'s doc for why `track` itself would be wrong
    // here). `POST refresh`'s own re-track (below) uses `track` directly —
    // that IS one of the two moments an unconditional reset is correct.
    // Deliberate exception to the 400-before-503 ordering the error mapping
    // below establishes: this runs BEFORE any per-route param validation, so
    // on a never-opened PR an invalid `?from=`/`?since=` reports the open's
    // 503 (offline) rather than the param's 400. It cannot be otherwise — a
    // scope param is only meaningful against the session's commit list, so
    // there is nothing to validate it against until the session exists. Every
    // route whose params DON'T depend on the session still validates first,
    // inside the route.
    const openTracked = async (): Promise<SessionEntry> => {
      const entry = await sessions.open(ref, boundDepsOf(servedOrRefused()));
      // The request is admitted for the PR until its response is done
      // (streams included): a release waits for it, and one that already
      // began answers owner_changed here (spec §2.5).
      const end = entry.session.ledger.admit();
      // A client that went away while the PR was opening has already
      // closed its response: nothing will end the request later.
      if (res.closed || res.destroyed) end();
      else res.on("close", end);
      seedFingerprints(ref, entry.session);
      startCarryOver(ref, entry.session);
      poller.touch(ref, statusBaseline(entry.session));
      if (!route.quiet) {
        triggerViewerRefresh(ref, entry, ctxOf(entry.session).account, (r, e) =>
          refreshViewerStateForEntry(r, e),
        );
      }
      return entry;
    };
    const checkRawIncarnation = (): void => {
      const asked = url.searchParams.get("incarnation");
      if (asked === null) return;
      if (
        scopedRead === null ||
        scopedRead.incarnation !== asked ||
        bindings.incarnationOf(ref)?.incarnation !== asked
      ) {
        throw new BindingGoneError();
      }
    };
    const directRequest = (
      body: unknown,
      admission: GitHubRequest["admission"],
    ): GitHubRequest => ({
      req,
      res,
      url,
      ref,
      params,
      body,
      served: servedOrRefused,
      scopedRead,
      checkRawIncarnation,
      openSession: openTracked,
      admission,
      answerAsset: state.answerAsset,
      stamp: state.stamp,
      snapshot: snapshot.asked,
    });
    if (route.identityFree && "direct" in serve) {
      return await serve.direct(directRequest(null, undefined));
    }
    if (unservedError !== null) throw unservedError;

    const op = url.searchParams.get("op");
    const epochParam = url.searchParams.get("epoch");
    let preAdmitted: {
      writeCtx: IdentityContext | undefined;
      admission: { lease: Lease; github: GitHub } | undefined;
    } | null = null;
    if (!("direct" in serve)) {
      // A write is admitted only as the PR's bound identity: its account, revision and
      // client. Checked before its operation id is registered, so a refusal the client retries
      // under the same id once answered (`account-unconfirmed`, `identity-unanswered`, "Post
      // as") records nothing under it.
      let writeCtx: IdentityContext | undefined;
      if (route.mutation !== undefined) {
        if (!state.servedCtx) throw new AccountChangedError("account changed");
        if (route.mutation === "github" && bindings.notice(ref) !== null) {
          throw new IdentityUnansweredError();
        }
        writeCtx = state.servedCtx;
      }
      const admission = writeCtx
        ? await admitMutation(writeCtx.account, writeCtx.github, req, bindings.incarnationOf(ref))
        : undefined;
      // A local review write (a mark, a check, an Undo) needs no writable account, but runs
      // only under the binding its gesture started under, as every PR write does.
      if (route.write && !writeCtx) admitIncarnation(req, bindings.incarnationOf(ref));
      preAdmitted = { writeCtx, admission };
      if (route.write && op !== null && epochParam !== null) {
        const held = hostOwners.get(`${ref.owner}/${ref.repo}`, ref.number);
        state.writeOpContext = operations.register(res, held, op, epochParam, (ledger) => {
          state.endWriteAdmit = ledger.admit();
        });
        if (state.writeOpContext === null) return;
      }
    }
    let body: unknown = null;
    if (early !== null && "error" in early) throw early.error;
    if (early !== null) body = early.body;
    else if (carriesBody(req.method)) body = await readBody(req);
    // What the body asks for is refused here, before a session is opened or GitHub is asked
    // anything.
    if (route.bodyNeeds?.asked(body)) {
      requireCapability(hostCapabilities(), route.bodyNeeds.capability);
    }
    if ("direct" in serve) {
      let leased: GitHubRequest["admission"];
      if (route.lease) {
        const ctx = servedOrRefused();
        leased = await admitMutation(ctx.account, ctx.github, req, bindings.incarnationOf(ref));
      }
      return await serve.direct(directRequest(body, leased));
    }
    const writeCtx = preAdmitted?.writeCtx;
    const admission = preAdmitted?.admission;
    let entry: SessionEntry;
    let rebuiltEntry = false;
    try {
      entry = await openTracked();
    } catch (error) {
      if (routeKey === "POST refresh" && error instanceof LocalCopyGoneError) {
        entry = await rebuildForRefresh(ref, servedOrRefused());
        const end = entry.session.ledger.admit();
        if (res.closed || res.destroyed) end();
        else res.on("close", end);
        rebuiltEntry = true;
      } else {
        throw error;
      }
    }
    if (route.write && !state.endWriteAdmit) {
      state.endWriteAdmit = entry.session.ledger.admit();
    }
    // The binding moved between admission and the open: the session that would serve
    // the write is another identity's. Refused, never re-routed.
    if (writeCtx && entry.session.account !== writeCtx.account) {
      throw new AccountChangedError("session identity changed");
    }
    requireSnapshot(snapshot.bound, () => entry.session.snapshotId);
    if (state.writeOpContext && entry.session.ledger !== state.writeOpContext.ledger) {
      return sendStaleEpoch(res, entry.session.ledger.epoch);
    }
    try {
      let scopes: RequestScopes;
      try {
        scopes = await prepareScopes(changeOnHost(ref), entry.session, url, body, routeKey);
      } catch (error) {
        if (routeKey === "POST refresh" && !rebuiltEntry && error instanceof LocalCopyGoneError) {
          entry = await rebuildForRefresh(ref, servedOrRefused());
          const end = entry.session.ledger.admit();
          if (res.closed || res.destroyed) end();
          else res.on("close", end);
          rebuiltEntry = true;
          scopes = await prepareScopes(changeOnHost(ref), entry.session, url, body, routeKey);
        } else {
          throw error;
        }
      }
      const signal = requestSignal(res);
      const result = ("change" in serve
        ? await serve.change(githubRouteChange(entry, ref, githubHost), url, body, scopes, {
            signal,
          })
        : await serve.session(
            entry,
            ref,
            url,
            body,
            scopes,
            state.writeOpContext ?? undefined,
            req,
            admission?.github,
            admission?.lease,
            {
              ...(rebuiltEntry ? { rebuilt: true } : {}),
              signal,
              served: servedOrRefused(),
            },
          )) ?? {
        ok: true,
      };
      // The identity it was served as was removed while it ran: its answer is void. A write
      // its operation id committed is answered committed all the same, with nothing it read.
      if (state.servedCtx && !identities.isLive(state.servedCtx)) {
        const settled = state.writeOpContext?.ops.peek(state.writeOpContext.id);
        if (settled?.status === "committed") return sendCommittedOperation(res, settled);
        throw new AccountChangedError("account changed");
      }
      requireSnapshot(snapshot.bound, () => sessions.peekEntry(ref)?.session?.snapshotId);
      return sendJson(res, 200, result);
    } catch (error) {
      requireSnapshot(snapshot.bound, () => sessions.peekEntry(ref)?.session?.snapshotId);
      throw error;
    }
  };

  /**
   * `launchIntent` of what the command line asked for. A page left open on this port may sign in
   * or out, or switch, meanwhile: it is then asked again as the account of now, so only what that
   * one is told fails the launch.
   */
  const askedIntent = async (
    asked: LaunchRequest,
  ): Promise<Awaited<ReturnType<typeof launchIntent>>> => {
    for (;;) {
      const generation = account.generation();
      const settled = (): boolean => stopped || account.generation() === generation;
      try {
        // oxlint-disable-next-line no-await-in-loop -- asked again only as another account
        const intent = await launchIntent(asked.target, {
          account,
          github: unadmittedRootGithub,
          capabilities: hostCapabilities(),
        });
        if (settled()) return intent;
      } catch (error) {
        if (settled()) throw error;
      }
    }
  };

  /** Opens the PR the launch named, or has its target resolved once the account can. */
  const prepareLaunch = async ({
    initial,
    target,
    error,
    asked,
  }: Launch): Promise<LaunchOpened> => {
    followRemotes();
    currentInitialPr = initial ? githubId(initial) : null;
    pendingLaunchTarget = target;
    launchFailure = error;
    launchKnown = asked === undefined;
    let opening = initial;
    if (asked !== undefined) {
      const intent = await askedIntent(asked);
      opening = intent.initial;
      currentInitialPr = opening ? githubId(opening) : null;
      pendingLaunchTarget = intent.launchTarget;
      launchKnown = true;
      tellLaunchChanged();
      if (stopped) return { session: null, refused: undefined, kept: false };
    }
    const generation = account.generation();
    const session = opening
      ? await openInitialOnGitHub(opening).catch((reason: unknown) => {
          // The account it was opened as is not the one of now: its tab opens it as that one.
          if (account.generation() !== generation) return null;
          throw reason;
        })
      : null;

    engineScope.add(
      account.onChange(() => {
        if (account.state().kind === "signed-in" && pendingLaunchTarget !== null) {
          void startPendingResolution();
        }
        tellLaunchChanged();
      }),
    );

    if (pendingLaunchTarget !== null) {
      void startPendingResolution();
    }
    const kept = pendingLaunchTarget !== null && account.state().kind !== "signed-in";
    return { session, refused: refused.message, kept };
  };

  /**
   * The auth payload: each stored identity's status from what is known of it (a live
   * non-default identity that is signed out needs sign-in; one not loaded stays available,
   * read without a credential), and a pinned identity the keychain refused named in `warning`
   * with `keychainRetry`, whatever the default's own state: such a refusal otherwise has no
   * place to show, and its tab has no way to Try again (`POST …/auth/keychain-retry`
   * already retries pinned identities too). One stored identity that only the default serves
   * reads the account's own status, so it is `authPayload`; one a retained pinned context still
   * serves (the other accounts were removed after it loaded) reads that context's health.
   */
  const authAnswerOfAccounts = (): AuthPayloadRead => {
    const base = withAnyCanAct(authPayload(account, hostCapabilities(), deviceFlow));
    const known = census();
    const projected =
      known.severalStored ||
      base.identities.some(({ userId }) => {
        const live = identities.liveFor({ userId });
        return live !== null && live.kind !== "default";
      });
    const payload = projected
      ? {
          ...base,
          identities: base.identities.map((identity) => ({
            ...identity,
            status: known.statusOf(identity.userId),
          })),
        }
      : base;
    const refusedLogins = keychainRetryUserIds()
      .map((userId) => storedLoginOf(userId))
      .filter((login): login is string => login !== null);
    if (refusedLogins.length === 0) return payload;
    const warning = keychainRefusalWarning(refusedLogins);
    return {
      ...payload,
      warning: payload.warning ? `${payload.warning} ${warning}` : warning,
      keychainRetry: true,
    };
  };

  /**
   * With two or more stored identities, whether any of them can act now (`actingCandidates`), so
   * the client keeps navigation open while the default is signed out but another can act. One
   * stored identity: unchanged.
   */
  const withAnyCanAct = (payload: AuthPayloadRead): AuthPayloadRead => {
    const { severalStored, anyActing } = census();
    return severalStored ? { ...payload, anyCanAct: anyActing } : payload;
  };

  /**
   * With two or more stored identities, each one's SAML needs-authorising orgs from its stored
   * reach (no freshness gate), each with its validated `/orgs/<login>/sso` link (null when
   * GitHub named the org only by id): a notice naming an identity follows the stored set. The
   * file is opened only while two or more can act (reach work); else what is already open.
   * One identity: unchanged, no reach read.
   */
  const withNeedsAuthorising = (payload: AuthPayloadRead): AuthPayloadRead => {
    const { severalStored, severalActing } = census();
    if (!severalStored) return payload;
    const reach = severalActing ? identityReach() : openedIdentityReach;
    if (!reach) return payload;
    const stored = account.identities();
    return {
      ...payload,
      identities: payload.identities.map((identity) => {
        const entry = stored.find((i) => i.userId === identity.userId);
        const orgs = entry === undefined ? [] : withheldSsoOrgsOf(reach, entry);
        if (orgs.length === 0) return identity;
        return {
          ...identity,
          needsAuthorising: orgs.map((org) => ({
            ...(org.id !== undefined ? { id: org.id } : {}),
            org: org.login,
            url: ssoAuthoriseUrl(hostProfile, org.login),
          })),
        };
      }),
    };
  };

  /**
   * With two or more stored identities, the "you" set (spec §4): every stored login, plus
   * `team:<org>/<slug>` tokens from persisted reach (within `teamsOf`'s 7-day freshness &
   * credential match; never opening `identity-reach.json` unless two or more can act).
   */
  const withYou = (payload: AuthPayloadRead): AuthPayloadRead => {
    const logins = youLogins();
    if (logins === undefined) return payload;
    const reach = census().severalActing ? identityReach() : openedIdentityReach;
    if (!reach) return { ...payload, you: logins };
    const at = now();
    const teams = new Set<string>();
    for (const entry of account.identities()) {
      for (const team of reach.teamsOf(entry.userId, at, entry.credentialAt)) {
        teams.add(`team:${team}`);
      }
    }
    const you = teams.size === 0 ? logins : [...logins, ...[...teams].toSorted()];
    return { ...payload, you };
  };

  /**
   * `payload` with who counts as "you" per provider (`AuthPayload.subjects`): GitHub's is its
   * `you` (with one identity stored, its login), each local provider's its declared viewer. With
   * one identity and no local provider it says nothing `login` does not: left out, so that
   * payload is unchanged.
   */
  const withSubjects = (payload: AuthPayloadRead): AuthPayloadRead => {
    if (payload.you === undefined && Object.keys(localSubjects).length === 0) return payload;
    const github = payload.you ?? (payload.login === null ? [] : [payload.login]);
    const subjects: Record<string, string[]> = { [GITHUB_PROVIDER]: github, ...localSubjects };
    return { ...payload, subjects };
  };

  /** A signed-out server names the token variables that are set but not used for it. */
  const withIgnoredTokenVariables = (payload: AuthPayloadRead): AuthPayloadRead => {
    if (payload.state !== "signed-out") return payload;
    const names = ignoredTokenVariables(host);
    return names.length === 0 ? payload : { ...payload, ignoredTokenVariables: names };
  };

  /** The accounts' payload, with reach's SAML warnings and you. */
  const authRead = (): AuthPayloadRead =>
    withIgnoredTokenVariables(withSubjects(withYou(withNeedsAuthorising(authAnswerOfAccounts()))));

  /** What every auth route answers. */
  const authAnswer = (): AuthPayload => authWithKeys(host, authRead());

  /** The queued comments, counted on disk: throws when they can't be. */
  const countOutbox = (): number => {
    lastOutboxCount = outbox.outboxCount(hostStateDir(), identities.signedIn);
    outboxCountFailing = false;
    return lastOutboxCount;
  };
  let lastOutboxCount = 0;
  let outboxCountFailing = false;
  /** `countOutbox`, or the last count known: one host's files keep no other's state unsaid. */
  const knownOutboxCount = (): number => {
    try {
      return countOutbox();
    } catch (error) {
      if (!outboxCountFailing) {
        console.error("purr: %s could not count its queued comments", host, error);
      }
      outboxCountFailing = true;
      return lastOutboxCount;
    }
  };
  const connectivityPayload = (outboxCount: number): ConnectivityPayload => ({
    ...connectivity.snapshot(),
    outboxCount,
    lastSync: dispatch.getLastSync(),
  });

  /** A stored identity's account as it is now (`HostAuthPayload`), which loads nothing. */
  const identityRevision = (userId: string): { revision: string | null; loading?: true } => {
    const ctx = identities.liveFor({ userId });
    if (ctx === null) {
      return { revision: null, ...(identities.isFollowing(userId) ? { loading: true } : {}) };
    }
    const revision = ctx.account.revision();
    return identities.loaded(ctx) ? { revision } : { revision, loading: true };
  };

  const hostSnapshot = (): EngineSnapshot => {
    // Another purr stores accounts in the same settings, which tell no one: they are noticed as
    // the page asks, when its window is looked at again. The accounts follow a change of theirs
    // meanwhile, and the pages are told once they have: this answer waits for nothing.
    identities.followAll();
    publishIfIdentitiesChanged();
    const { identities: stored, ...auth } = authRead();
    return {
      auth: authWithKeys<HostAuthPayload>(host, {
        ...auth,
        identities: stored.map((identity) => ({
          ...identity,
          ...identityRevision(identity.userId),
        })),
      }),
      connectivity: connectivityPayload(knownOutboxCount()),
    };
  };

  /** The routes one host answers whose path names nothing more: its sign-in and accounts. */
  const hostRoutes: Readonly<Record<HostRouteKey, RouteHandler>> = {
    "POST auth/keychain-retry": async (_url, _body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      try {
        await account.retryKeychain();
        // Then every pinned identity the keychain refused (a read, or saving a rotated
        // credential), one prompt at a time: the user's "Try again" is for the keychain, not
        // for one identity.
        for (const ctx of identities.live()) {
          if (ctx === identities.default) continue;
          const state = ctx.account.state();
          if ("keychainRetry" in state && state.keychainRetry) await ctx.account.retryKeychain();
        }
        const p = startPendingResolution();
        if (p) await p;
        return authAnswer();
      } catch (err: unknown) {
        throw authRouteError(err);
      }
    },

    "POST auth/device": async (_url, _body, _signal, req): Promise<DeviceCodeResponsePayload> => {
      rejectStaleRevision(account, req);
      return await deviceFlow.start();
    },

    "DELETE auth/device": (_url, _body, _signal, req): { ok: true } => {
      rejectStaleRevision(account, req);
      deviceFlow.cancel();
      return { ok: true };
    },

    "GET auth/gh-accounts": async (_url, _body, _signal, req): Promise<GhAccountsPayload> => {
      rejectStaleRevision(account, req);
      const listed = await account.ghAccounts();
      return {
        supported: listed.supported,
        installed: listed.installed,
        accounts: listed.accounts.map(({ name, active }) => ({ name, active })),
      };
    },

    "POST auth/gh": async (_url, body, _signal, req): Promise<SignInPayload> => {
      rejectStaleRevision(account, req);
      const { ghAccount } = asGhBody(body);
      // AGENTS.md §6: a `--user` value is only ever a name gh itself listed.
      const listed = await account.ghAccounts();
      if (!listed.installed) {
        throw new BadRequest("GitHub CLI is not installed", "gh-unavailable");
      }
      let pinned: string | null = null;
      if (listed.supported) {
        if (listed.accounts.length === 0) {
          throw new BadRequest(`GitHub CLI is not signed in to ${host}`, "gh-unavailable");
        }
        const match = listed.accounts.find((a) => a.name === ghAccount);
        if (!match) {
          throw new BadRequest("GitHub CLI has no account by that name", "gh-account-unknown");
        }
        pinned = match.name;
      } else if (ghAccount !== undefined) {
        throw new BadRequest(
          "This GitHub CLI can't list its accounts, so purr can only use its active one",
          "gh-account-unknown",
        );
      }
      try {
        const { replaced } = await account.useGh(pinned);
        const p = startPendingResolution();
        if (p) await p;
        return signInPayload(authAnswer(), replaced);
      } catch (err: unknown) {
        if (err instanceof SignedOutError) {
          throw new BadRequest(err.message, "gh-unavailable");
        }
        if (isUnauthorized(err)) {
          throw new BadRequest("GitHub didn't accept GitHub CLI's token.", "bad-credentials");
        }
        throw authRouteError(err);
      }
    },

    "POST auth/token": async (_url, body, _signal, req): Promise<SignInPayload> => {
      rejectStaleRevision(account, req);
      const token = asTokenBody(body).token.trim();
      if (!token) {
        throw new BadRequest("Token is required", "token-required");
      }
      try {
        const { replaced } = await account.activate("token", token);
        const p = startPendingResolution();
        if (p) await p;
        return signInPayload(authAnswer(), replaced);
      } catch (err: unknown) {
        if (err instanceof SecretStoreError) {
          throw new BadRequest(
            "The system keychain refused to store the credential.",
            "keychain-refused",
          );
        }
        if (isUnauthorized(err)) {
          throw new BadRequest("GitHub didn't accept that token.", "bad-credentials");
        }
        throw authRouteError(err);
      }
    },

    "POST auth/identities/activate": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, host);
      const entry = account.identities().find((i) => i.userId === userId);
      try {
        await account.activateIdentity(userId);
        const p = startPendingResolution();
        if (p) await p;
        return authAnswer();
      } catch (err: unknown) {
        if (err instanceof SecretStoreError) {
          throw new BadRequest(
            "The system keychain refused to open the saved sign-in.",
            "keychain-refused",
          );
        }
        if (isUnauthorized(err)) {
          throw new BadRequest(
            `GitHub no longer accepts the saved sign-in for @${entry?.login ?? userId}.`,
            "bad-credentials",
          );
        }
        if (err instanceof SignedOutError) {
          // gh has no sign-in for that account, or purr has no saved credential for it.
          throw new BadRequest(
            err.message,
            entry?.source === "gh" ? "gh-unavailable" : "bad-credentials",
          );
        }
        throw authRouteError(err);
      }
    },

    "POST auth/identities/remove": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, host);
      // Reach is only ever written while two or more identities can act (spec §12), so only
      // then, or once the store is open, can the removed identity have a record to drop. Judged
      // before the removal, which may leave one: this one write is the removal's own, and the
      // store is never opened for it when one identity could act.
      const hadReach = census().severalActing || openedIdentityReach !== undefined;
      try {
        await account.removeIdentity(userId);
        if (hadReach) {
          try {
            identityReach().removeIdentity(userId);
          } catch (error) {
            // The identity is removed; a record left behind decides nothing (a re-added
            // identity signs in with a new credentialAt).
            console.error("purr: could not drop a removed identity's reach:", error);
          }
        }
        const p = startPendingResolution();
        if (p) await p;
        return authAnswer();
      } catch (err: unknown) {
        throw authRouteError(err);
      }
    },

    /**
     * "Check again" (spec §7): refreshes a stored identity's reach now, past the surprise
     * cooldown, dropping SAML orgs noted from refusals. An explicit click, like binding a tab,
     * so it may build that identity's context (reading its credential). The controller tells
     * the bound PRs whose owner's SAML state changed; nothing with one stored identity.
     */
    "POST auth/identities/reach-refresh": async (
      _url,
      body,
      _signal,
      req,
    ): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, host);
      if (!account.identities().some((i) => i.userId === userId)) {
        throw authRouteError(new AccountChangedError("That identity is no longer stored"));
      }
      // Never a quiet answer that checked nothing: an identity that cannot act is refused (the
      // client does not offer the check for it).
      if (reachController && !census().acting.some((i) => i.userId === userId)) {
        throw new BadRequest("This identity needs to sign in before it can be checked again.");
      }
      await reachController?.refreshNow(userId, { allowBuild: true });
      return authAnswer();
    },

    /**
     * "Load" on a not-live identity in the browse list's identity filter (spec §11): builds that
     * identity's context, reading its credential, and waits for its first load. An explicit
     * click, like "Check again"; the list never builds one. Answers the auth payload, whose
     * `identities` entry says why when the identity settled signed out. Only while two or more
     * identities are stored (the one that can act may be the only one to load); otherwise there
     * is nothing to load.
     */
    "POST auth/identities/load": async (_url, body, _signal, req): Promise<AuthPayload> => {
      if (!census().severalStored) throw new NotFound("no identity to load");
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, host);
      if (!account.identities().some((i) => i.userId === userId)) {
        throw authRouteError(new AccountChangedError("That identity is no longer stored"));
      }
      let ctx: IdentityContext;
      try {
        ctx = identities.contextFor({ userId });
      } catch (error) {
        if (error instanceof UnknownIdentityError) {
          throw authRouteError(new AccountChangedError("That identity is no longer stored"));
        }
        throw error;
      }
      await ctx.account.ready;
      return authAnswer();
    },

    /** Updates a stored identity's display label and/or color without bumping generation. */
    "POST auth/identities/profile": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId, label, color } = asIdentityProfileBody(body, host);
      let updated: boolean;
      try {
        updated = await account.updateIdentityProfile(userId, {
          ...(label !== undefined ? { label } : {}),
          ...(color !== undefined ? { color } : {}),
        });
      } catch (err: unknown) {
        throw new BadRequest(
          err instanceof Error ? err.message : "Invalid identity profile",
          "invalid-body",
        );
      }
      if (!updated) {
        throw authRouteError(new AccountChangedError("That identity is no longer stored"));
      }
      publishIfIdentitiesChanged();
      return authAnswer();
    },

    /**
     * "Keep" on the source notice (spec §13): any stored identity, no new generation. A
     * non-active identity's pinned account reads the flag from settings; `confirmed()` is how
     * an account sees a confirmation made elsewhere, so its waiting writes (an outbox replay)
     * go now rather than at its next lease.
     */
    "POST auth/confirm": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, host);
      try {
        await account.confirm(userId);
        for (const ctx of identities.live()) {
          if (ctx.kind !== "default" && ctx.kind.pinned === userId) ctx.account.confirmed();
        }
        return authAnswer();
      } catch (err: unknown) {
        throw authRouteError(err);
      }
    },

    /** Removes the active identity; the next one, if any, becomes active. */
    "POST auth/sign-out": async (_url, _body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      try {
        await account.signOut();
        return authAnswer();
      } catch (err: unknown) {
        throw authRouteError(err);
      }
    },
  };

  /** Answers with the history of the clone in `dir`, after `action` on its download. */
  const serveClone = async (
    res: ServerResponse,
    dir: string,
    { owner, repo: name }: CloneId,
    action: ReturnType<typeof cloneAction>,
  ): Promise<void> => {
    if (!deepen) throw new DeepenDisabledError();
    const repo = `${owner}/${name}`;
    // 404, never a clone: the cache dir either exists or this repo has
    // never been opened on this machine, and a poll must not create it.
    if (!existsSync(dir)) {
      sendJson(res, 404, { error: `no cached clone for ${repo}`, code: "clone_missing" });
      return;
    }
    // `existsSync` was not enough. A cache SLOT can be a symlink to the
    // user's own clone — a supported layout the janitor explicitly refuses
    // to delete for exactly this reason — and `POST …/deepen` on one would
    // have run a fetch job inside somebody's working repository. Every action
    // is gated: purr never reports on, and never touches, a directory it
    // did not create.
    if (!isManagedCloneDir(dir)) {
      sendJson(res, 409, {
        error: `${repo}'s cache slot is not a clone purr created — purr never downloads history into a directory it does not own`,
        code: "clone_unmanaged",
      });
      return;
    }
    if (action === "cancel") {
      sendJson(res, 200, await deepen.cancel(dir, repo));
      return;
    }
    sendJson(
      res,
      200,
      action === "deepen"
        ? await deepen.ensure(dir, repo, {
            consented: true,
            github: deepenClientOf(owner, name),
          })
        : await deepen.state(dir, repo),
    );
  };

  /** `serveClone` for the clone in storage with this id, when it is one of this host. */
  const serveStoredClone = async (
    res: ServerResponse,
    id: string,
    action: ReturnType<typeof cloneAction>,
  ): Promise<void> => {
    if (!storage) throw new StorageDisabledError();
    const found = storage.cloneById(id);
    if (found?.clone.host !== host) {
      sendJson(res, 404, {
        error: "that clone is no longer in storage",
        code: "clone_missing",
      });
      return;
    }
    // Nothing is awaited between that look at the disk and `deepen.ensure`, which has the clone in
    // use from its call on, so what was found stays until the download has started.
    await serveClone(res, found.dir, found.clone, action);
  };

  /**
   * Answers the routes of one host whose path names a user or a repository: a profile, a clone's
   * history, a read of a repository. False, with nothing sent, for a `tail` that names neither:
   * which methods each takes was judged before (`isHostPattern`).
   */
  const serveHostPattern = async (
    { req, res, url }: EngineRequest,
    tail: string,
    body: unknown,
  ): Promise<boolean> => {
    const [, storedId, storedAction] = STORED_CLONE_TAIL.exec(tail) ?? [];
    if (storedId !== undefined) {
      await serveStoredClone(res, storedId, cloneAction(storedAction));
      return true;
    }
    const userMatch = USER_TAIL.exec(tail);
    if (userMatch?.[1]) {
      const login = loginOfSegment(userMatch[1]);
      const { status, body: profile } = profileAnswer(login, await userProfile(login));
      sendJson(res, status, profile);
      return true;
    }
    const cloneMatch = REPO_CLONE_TAIL.exec(tail);
    if (cloneMatch?.[1] && cloneMatch[2]) {
      const [, owner, name, action] = cloneMatch;
      if (!isValidRepoSegment(owner) || !isValidRepoSegment(name)) {
        throw new BadRequest(`invalid repo: ${owner}/${name}`);
      }
      const id = { host, owner: owner.toLowerCase(), repo: name.toLowerCase() };
      await serveClone(res, cloneDirFor(id), id, cloneAction(action));
      return true;
    }
    const reposMatch = REPOS_TAIL.exec(tail);
    if (reposMatch?.[1] && reposMatch[2] && reposMatch[3]) {
      const [, ownerRaw, repoRaw, read] = reposMatch;
      if (!isValidRepoSegment(ownerRaw) || !isValidRepoSegment(repoRaw)) {
        throw new BadRequest(`invalid repo: ${ownerRaw}/${repoRaw}`);
      }
      const owner = ownerRaw.toLowerCase();
      const repo = repoRaw.toLowerCase();
      // The clone as selected: a ready session's, the cache slot, the working directory or a
      // saved path.
      const select = async (): Promise<string | null> => {
        let selected: string | null = null;
        const matchingRefs = sessions
          .openRefs()
          .filter((r) => r.owner === owner && r.repo === repo);
        for (const candidate of matchingRefs) {
          const ready = sessions.peek(candidate);
          if (ready) {
            selected = ready.dir;
            break;
          }
        }
        if (!selected) {
          const cacheDir = cloneDirFor({ host, owner, repo });
          if (existsSync(cacheDir)) {
            selected = cacheDir;
          } else if (matchingRefs[0]) {
            const entry = await sessions.open(
              matchingRefs[0],
              boundDepsOf(await bindings.resolve(matchingRefs[0])),
            );
            selected = entry.session.dir;
          } else {
            const cwd = process.cwd();
            if (
              (await git.insideRepo()) &&
              (await git.remoteRepoOf(cwd, host))?.toLowerCase() === `${owner}/${repo}`
            ) {
              selected = cwd;
            } else {
              for (const saved of store.listSessions(host)) {
                if (
                  saved.repo.toLowerCase() === `${owner}/${repo}` &&
                  saved.repoPath &&
                  existsSync(saved.repoPath)
                ) {
                  selected = saved.repoPath;
                  break;
                }
              }
            }
          }
        }
        return selected;
      };
      await serveRepoRead(res, url, req.method, body, {
        owner,
        repo,
        tail: read,
        select,
        change: changeOnHost({ owner, repo, number: 0 }),
        producer: repoProducerSessionFor,
        // A global read downloads with a reader of the repository's open PRs.
        ensureHistory: historyDownload(`${owner}/${repo}`, () => deepenClientOf(owner, repo)),
        rawCache: IMMUTABLE_BYTES_CACHE,
      });
      return true;
    }
    return false;
  };

  /** `as`, as the answer to a failed request names it. */
  const errorAccountOf = (as: Account): ErrorAccount => {
    const curState = as.state();
    return {
      host: as.host().host,
      source: curState.kind === "signed-in" ? curState.source : undefined,
      login:
        curState.kind === "signed-in"
          ? curState.principal.login
          : (as.lastKnownPrincipal()?.login ?? undefined),
    };
  };
  /** Tells the host's connection of a failure of the network, and what to answer it with. */
  const unreachable = (error: unknown): { error: string; offline: true } => {
    if (error instanceof git.GitError) {
      connectivity.reportGitHubFailure(new GitHubNetworkError(error.message, { cause: error }));
    }
    return { error: OFFLINE_MESSAGE, offline: true };
  };
  /**
   * The clone a LIVE session's `dir` points at can vanish out from under
   * it — evicted by this process's own janitor (past the grace floor,
   * §2.2), or by `purr gc --all` from another terminal (which has no
   * `SessionManager` of its own and so protects nothing at all — the
   * accepted cross-instance gap, §6). Every git call a route makes used to fold
   * "the repo directory is gone" into the same empty/null answer as
   * "git ran and legitimately found nothing", so a route hit after that
   * happened served a silent 200 with an empty diff or line array —
   * `git.RepoMissingError` (thrown by `gitOrNull` specifically for the
   * gone-directory case) is what `answerFailure` answers instead.
   * Never a bare 500: 503 with a stable `code`, and the cached session is
   * invalidated so the NEXT request for this PR rebuilds from scratch —
   * `resolveRepoDir`'s own `exists()` check is false for the gone path,
   * so that rebuild re-clones transparently, same as any first-ever open.
   */
  const forgetClone = (ref?: PrRef, ownerRepo?: { owner: string; repo: string }): void => {
    if (ref) {
      sessions.markGone(ref);
      sharedReviews.delete(legacyKey(ref));
      forgetViewerReviews(ref);
    } else if (ownerRepo) {
      for (const openRef of sessions.openRefs()) {
        if (openRef.owner === ownerRepo.owner && openRef.repo === ownerRepo.repo) {
          sessions.markGone(openRef);
          sharedReviews.delete(legacyKey(openRef));
          forgetViewerReviews(openRef);
        }
      }
    }
    moveService.clearCache();
  };

  /**
   * Serves a request on a GitHub PR's path, the one entry for every change route of this host.
   * The route is refused when the PR is not served what it needs (`described`), before any
   * identity is chosen and before anything is opened or acquired; then the request is admitted
   * (its identity resolved and its session opened as its route asks) and dispatched to its
   * handler, the route's neutral one or this host's own.
   */
  const serveRequest = async (
    { req, res, url, abandoned, stamp }: EngineRequest,
    ref: PrRef,
    routed: ChangeRouted | null,
  ): Promise<boolean> => {
    // A PR route answers as its bound identity (spec §8.3).
    let stampAccount = account;
    /**
     * Answers the asset at `target` read as `as`: admitted by `assetEntry` for its host (the
     * token only to the attachment host that matches it), then its bytes, or why the read
     * stopped.
     */
    const answerAsset = async (target: URL, as: Account, cacheControl: string): Promise<void> => {
      const entry = assetEntry(target, as.host().host);
      if (!entry) throw new BadRequest("disallowed asset url");
      let authorize = NO_TOKEN;
      if (entry.sendToken) {
        try {
          authorize = currentLeaseAuthorizer(as, await as.lease());
        } catch (error) {
          if (!(error instanceof SignedOutError)) throw error;
        }
      }
      const signal = AbortSignal.any([abandoned, AbortSignal.timeout(assetTimeoutMs)]);
      let result: AssetResult;
      try {
        result = await fetchAsset(target, authorize, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        if (abandoned.aborted) return; // the client hung up: nobody to answer
        return sendJson(res, 504, { error: "upstream asset timed out" });
      }
      if (!result.ok) return sendJson(res, result.status, { error: result.error });
      sendUntrustedBytes(res, result.bytes, result.contentType, cacheControl, result.filename);
    };
    // What the route's admission leaves for its error answer and its end (`serveGitHub`).
    const change: ChangeRequestState = {
      servedCtx: undefined,
      servedGeneration: 0,
      scopedGuard: null,
      writeOpContext: null,
      endWriteAdmit: undefined,
      stamp: (served) => {
        stampAccount = served;
        stamp(() => served.revision());
      },
      answerAsset,
    };
    try {
      const id = githubId(ref);
      const { capabilities } = described();
      const snapshot = admitRoute(url, id, routed, capabilities);
      const reading = readEarly(req, routed, capabilities);
      const early = reading && (await reading);
      const neutral = routed ? services.handlers[routed.key] : undefined;
      const serve = neutral ? { change: neutral } : routed && githubHandlers[routed.key];
      if (!routed || !serve) return false;
      await serveGitHub(req, res, url, ref, routed, serve, early, change, snapshot);
      return true;
    } catch (failed) {
      // A scoped read whose binding ended meanwhile answers that, whatever its route failed with.
      const { scopedGuard, servedCtx } = change;
      const caught = scopedGuard === null ? failed : scopedGuard.settle(failed);
      // A PR bound to a stored identity other than the default's, signed out: not the global
      // sign-in screen while the active identity is signed in (the default's stays 401).
      const error =
        caught instanceof SignedOutError &&
        servedCtx !== undefined &&
        servedCtx.kind !== "default" &&
        servedCtx.kind.pinned !== identities.default.account.storedUserId() &&
        servedCtx.account.state().kind === "signed-out"
          ? new IdentitySignedOutError(storedLoginOf(servedCtx.kind.pinned))
          : answeredError(caught);
      if (change.writeOpContext && error instanceof NotOwnerError) {
        const current = hostOwners.get(`${ref.owner}/${ref.repo}`, ref.number);
        sendStaleEpoch(res, current?.epoch ?? null);
        return true;
      }
      // Its error names its bound identity, the one its response is stamped with.
      const errorAccount = errorAccountOf(stampAccount);
      const samlOwner = servedCtx
        ? samlOwnerOf(error, ref, servedCtx, change.servedGeneration)
        : undefined;
      answerFailure(res, error, {
        scope: routeScopeOf(req, url),
        isPr: true,
        account: errorAccount,
        samlOwner,
        repoPath: githubWireRef(host, ref, { several: several() })?.repoPath,
        forgetClone: () => forgetClone(ref),
        unreachable,
        now,
      });
      return true;
    } finally {
      // An ended handler has settled its id: one still pending was refused before its route ran
      // (its body, session, scopes or identity, or an ownership that ended), so nothing of it
      // reached GitHub. The one place such a refusal is recorded.
      const { writeOpContext } = change;
      if (writeOpContext?.ops.peek(writeOpContext.id)?.status === "pending") {
        writeOpContext.ops.refuse(writeOpContext.id);
      }
      change.endWriteAdmit?.();
    }
  };

  /**
   * Answers `failed`, of a request naming none of the host's PRs, as the default account;
   * `ownerRepo` is the repository it named.
   */
  const answerHostFailure = (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    failed: unknown,
    ownerRepo?: { owner: string; repo: string },
  ): void => {
    answerFailure(res, answeredError(failed), {
      scope: routeScopeOf(req, url),
      isPr: false,
      account: errorAccountOf(account),
      forgetClone: () => forgetClone(undefined, ownerRepo),
      unreachable,
      now,
    });
  };
  /** `serveHostPattern`, its failures answered. */
  const servePattern = async (
    request: EngineRequest,
    tail: string,
    body: unknown,
  ): Promise<boolean> => {
    try {
      return await serveHostPattern(request, tail, body);
    } catch (error) {
      const [, owner, repo] = REPOS_TAIL.exec(tail) ?? [];
      const ownerRepo =
        owner && repo ? { owner: owner.toLowerCase(), repo: repo.toLowerCase() } : undefined;
      answerHostFailure(request.req, request.res, request.url, error, ownerRepo);
      return true;
    }
  };
  /**
   * `route` answering for itself: what it gave, or its failure. What it did to the identities is
   * published once it has run, whatever became of it.
   */
  const answeringRoute =
    (route: RouteHandler): RouteHandler =>
    async (url, body, signal, req, res) => {
      authRouteRuns(res);
      try {
        try {
          const result = await route(url, body, signal, req, res);
          if (res.headersSent || res.writableEnded) return;
          return sendJson(res, 200, result ?? { ok: true });
        } finally {
          publishIfIdentitiesChanged();
        }
      } catch (error) {
        return answerHostFailure(req, res, url, error);
      }
    };

  // The reconnect replay: the moment any gh call flips the tracker back
  // online (in practice the poller's 60s probe), the outbox replays through
  // the normal mutations — single-flighted per principal inside
  // `replayAllOutboxes`, so a burst of concurrent successes still replays
  // exactly once. Each identity replays the entries it owns, as itself.
  // Replay runs in each PR's owner process: it takes the PR's lock when no live process
  // holds it (a closed tab, after a restart), without building a session, and admits its
  // work on the PR's ledger until the last removal is on disk, so the PR is never released
  // mid-dispatch; a lock it took for the replay alone is released once that settles. A PR
  // another live process owns is left to that process.
  /** PR keys whose lock a replay is taking: that acquisition must not trigger another replay. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR locks being taken by a replay
  const replayClaims = new Map<ChangeKey, number>();
  const claimForReplay = async (box: outbox.Outbox): Promise<(() => void) | null> => {
    const repo = box.repo.toLowerCase();
    const [owner = "", name = ""] = repo.split("/");
    const ref: PrRef = { owner, repo: name, number: box.number };
    const key = changeKey(changeOnHost(ref));
    // Taken only for this replay: given back once it settles, so another purr window can
    // open the PR (a held PR answers it `owned_elsewhere`).
    const fresh = hostOwners.get(repo, box.number) === undefined;
    replayClaims.set(key, (replayClaims.get(key) ?? 0) + 1);
    let ledger: Ledger;
    try {
      ledger = await hostOwners.acquire(repo, box.number);
    } catch (error) {
      if (
        error instanceof OwnedElsewhereError ||
        error instanceof NotOwnerError ||
        error instanceof OwnerBudgetError
      ) {
        return null;
      }
      // Passed over: its comments stay queued, and the PRs after it are replayed all the same.
      if (error instanceof ReleaseFailedError) {
        console.error(`purr: replaying ${labelOf(ref)}'s outbox failed`, error);
        return null;
      }
      throw error;
    } finally {
      const left = (replayClaims.get(key) ?? 1) - 1;
      if (left === 0) replayClaims.delete(key);
      else replayClaims.set(key, left);
    }
    let end: () => void;
    try {
      end = ledger.admit();
    } catch (error) {
      if (error instanceof NotOwnerError) return null;
      throw error;
    }
    return () => {
      end();
      if (!fresh) return;
      // A tab that opened the PR meanwhile (a session, or one still building) keeps it.
      const opened = sessions.openRefs().some((other) => legacyKey(other) === legacyKey(ref));
      if (opened || ledger.admitted > 0 || hostOwners.leased(ref)) return;
      void hostOwners.release(ref).catch((error: unknown) => {
        console.error(`purr: releasing ${labelOf(ref)} failed`, error);
      });
    };
  };
  /**
   * Lets `replay` run with nobody waiting for it: what it fails with is logged with the host,
   * since a rejection left to nobody ends the process, and every host's PRs with it.
   */
  const replayUnawaited = (replay: () => Promise<void>): void => {
    void replay().catch((error: unknown) => {
      console.error("purr: %s could not replay its queued comments", host, error);
    });
  };
  const runReplayFor = async (ctx: IdentityContext, only?: { repo: string; number: number }) => {
    if (!connectivity.isOnline()) return;
    await withWriteLease(ctx.account, ctx.github, null, async (gh, lease) => {
      const activeReplayDeps = makeReplayDeps(gh, ctx);
      await outbox.replayAllOutboxes(activeReplayDeps, {
        stateDir: hostStateDir(),
        currentPrincipal: lease.principal,
        claim: claimForReplay,
        ...(only ? { only } : {}),
        onSyncResult: (res) => {
          dispatch.setLastSync(res);
        },
      });
    });
  };
  /** The context of a signed-in identity owning queued entries, or null when it's gone. */
  const replayContextOf = (owner: Principal): IdentityContext | null => {
    try {
      return identities.contextFor({ userId: owner.userId });
    } catch (error) {
      // Removed since the queue was read (its entries are held now), or the server is
      // closing.
      if (error instanceof UnknownIdentityError || error instanceof DisposedError) return null;
      throw error;
    }
  };
  let unsubscribeReplay = (): void => {};
  /** Set by `stop`, which `close` runs too: nothing new is opened, though requests may still end. */
  let stopped = false;
  let closed = false;

  /** What runs only once the launch's PR has been opened: replay, then the reach refresh. */
  const start = (): void => {
    if (stopped) return;
    // A fresh acquisition replays the PR's queued entries: a PR whose owner exited is replayed
    // by the next process to take it, even one that stays online.
    replayAcquired = (ledger, ref) => {
      if (replayClaims.has(ledger.key) || !connectivity.isOnline()) return;
      const only = { repo: ledger.repo, number: ledger.number };
      const replayers = outbox.queuedOwnersAt(
        ledger.repo,
        ledger.number,
        hostStateDir(),
        identities.signedIn,
      );
      for (const owner of replayers) {
        const ctx = replayContextOf(owner);
        if (!ctx) continue;
        void (async () => {
          await ctx.account.ready;
          await runReplayFor(ctx, only);
        })().catch((error: unknown) => {
          console.error(`purr: replaying ${labelOf(ref)}'s outbox failed`, error);
        });
      }
    };
    /**
     * Every live context replays, and so does every signed-in identity owning a queued entry on
     * this host (spec §8.3). Such an identity's context is built here, so its credential is
     * read only because it has work. It is awaited ready first: a new account reads as signed
     * out until its load settles, and the write lease's waits (unverified, unconfirmed) decide
     * from the state they see before asking for the lease.
     */
    const runReplay = async () => {
      const live = identities.live();
      const onDemand: IdentityContext[] = [];
      for (const owner of outbox.queuedOwners(hostStateDir(), identities.signedIn)) {
        const ctx = replayContextOf(owner);
        if (!ctx) continue;
        if (!live.includes(ctx) && !onDemand.includes(ctx)) onDemand.push(ctx);
      }
      await Promise.all([
        ...live.map((ctx) => runReplayFor(ctx)),
        ...onDemand.map(async (ctx) => {
          await ctx.account.ready;
          await runReplayFor(ctx);
        }),
      ]);
    };

    triggerReplay = (ctx) => {
      replayUnawaited(() => runReplayFor(ctx));
    };

    unsubscribeReplay = connectivity.onTransition((online) => {
      if (!online) return;
      retryRepoName();
      replayUnawaited(runReplay);
    });
    // Entries left over from a previous run (the server was killed while
    // offline) replay on startup too — if GitHub is still unreachable, the
    // first dispatch fails, flips the tracker offline, and aborts cleanly.
    if (outbox.outboxCount(hostStateDir(), identities.signedIn) > 0) {
      replayUnawaited(runReplay);
    }
    if (reachRefresh) {
      // Last, once every hook it calls exists: it starts refreshing live contexts at once (and
      // does nothing while fewer than two identities can act).
      const controller = createReachController({
        contexts: identities,
        store: identityReach,
        onUpdated: (_userId, ssoOwners, teamsChanged) => {
          publishPrActingUnder(ssoOwners);
          // The "you" set carries the effective teams; clients re-read the auth answer.
          if (teamsChanged) tellAccountsChanged();
        },
      });
      reachController = controller;
    }
  };

  /**
   * Runs every one of `steps`, in order: what ends the engine is not left out because a step
   * before it failed. The first failure is the caller's, once all have run; any other is logged.
   */
  const endAll = (steps: readonly (() => void)[]): void => {
    const failures: unknown[] = [];
    for (const step of steps) {
      try {
        step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 0) return;
    const [first, ...others] = failures;
    for (const error of others) console.error("purr: %s could not end all it holds", host, error);
    throw first;
  };
  const stop = (): void => {
    stopped = true;
    endAll([
      () => poller.stop(),
      () => reachController?.dispose(),
      () => deviceFlow.dispose(),
      () => inFlightReviewRefreshes.clear(),
    ]);
  };
  // Never leak debounced viewed-sync timers or stale cache maps past the server
  // they were started for (tests close and discard many servers over a run).
  const close = (): void => {
    if (closed) return;
    closed = true;
    endAll([
      stop,
      () => engineScope.dispose(),
      () => unsubscribeReplay(),
      () => lastCompletedFingerprints.clear(),
      () => rollupRefreshFailing.clear(),
      () => reviewRefreshFailing.clear(),
      () => dispatch.stop(),
      // Never leave a git child writing into a cache dir the NEXT purr instance's
      // at-start sweep might rename out from under it (design §3.4.6). NOT the whole
      // story on its own: the server's `close` does not fire while any request is still in
      // flight, so a signal calls `stopAll` itself, before this: see `createShutdown`
      // (`src/launch.ts`). This still covers every OTHER way a server is stopped (a test's
      // own close, a launch that fails).
      () => deepen?.stopAll(),
      () => unsubscribeShallowRefresh?.(),
      () => mergeOps.stop(),
    ]);
  };

  complete = true;
  unlessMade.move();
  return {
    host,
    openTarget: () => ({
      origin: hostProfile.web,
      currentRepo: () => unadmittedRootGithub.currentRepoOrNull(),
      resolveArgument: (argument) =>
        resolveLaunchTarget(unadmittedRootGithub, argument, {
          origin: hostProfile.web,
          capabilities: hostCapabilities(),
        }),
    }),
    noteOpen: (refs) => poller.noteOpen(refs),
    activity: (asked, active) => {
      poller.noteActivity(active);
      return Object.fromEntries(
        asked.map(({ locator, ref }) => [locator, wireActivity(host, ref, poller.activity(ref))]),
      );
    },
    identity: async (asked) => {
      // One read per PR, however many spellings name it: each spelling gets its answer.
      const refs = new Map<string, PrRef>();
      for (const { ref } of asked) if (!refs.has(legacyKey(ref))) refs.set(legacyKey(ref), ref);
      poller.noteOpen([...refs.values()]);
      return wireIdentities(host, asked, await prIdentities([...refs.values()]));
    },
    readAs,
    search,
    recents,
    presence: (window, hints) => {
      if (hints !== null) {
        // With one stored identity they are ignored (spec §12) and the window's hints are
        // cleared, as when it named none (its gate closed), for which the account is not read. A
        // hint counts only while the identity it names is live and can act; it never builds a
        // context. The bindings keep them by GitHub's own PR keys (`legacyKey`) and user ids.
        const counted = hints.length > 0 && census().severalStored ? hints : [];
        const hinted = counted.flatMap(({ ref, identityKey: key }) => {
          const named = userIdOfKey(key, host);
          return "userId" in named ? [[legacyKey(ref), named.userId] as const] : [];
        });
        bindings.noteRemembered(window, new Map(hinted));
      }
      // Any presence update: bindings no window shows, with no session and no flight, go,
      // memory only (S4-05). A lease that lapsed without an update is caught here too.
      bindings.evictIdle();
    },
    whitespaceModeChanged: (before, after) => {
      for (const ref of sessions.openRefs()) {
        const session = sessions.peek?.(ref);
        if (!session) continue;
        pushViewedForModeFlip(session, before, after)
          .then((flips) => pushImplicitViewed(session, ref, flips, true))
          .catch((e) => {
            console.error(
              `purr: pushViewedForModeFlip failed: ${e instanceof Error ? e.message : String(e)}`,
            );
          });
      }
    },
    browse,
    accountCount: () => {
      // One signed in whose entry isn't written yet is an account too.
      const signedIn = account.state().kind === "signed-out" ? 0 : 1;
      return Math.max(census().stored.length, signedIn);
    },
    canAct: (key) => {
      const [userId] = userIdsOfKeys([key], host);
      return census().acting.some((identity) => identity.userId === userId);
    },
    usageAccounts: () => accountIdentities(account),
    revision: () => account.revision(),
    errorAccount: () => errorAccountOf(account),
    reportedAccount: account,
    unreachable,
    hostRoute: (key) => answeringRoute(hostRoutes[key]),
    snapshot: hostSnapshot,
    launchOutcome,
    startedIn,
    lookUpForPage,
    serve: serveRequest,
    servePattern,
    prepareLaunch,
    start,
    listening: () => {
      if (!stopped) mergeOps.start();
    },
    stop,
    close,
    detach: () => {
      stopAccountChanges();
      stopOwnerReleases();
      stopOwnerAcquires();
      // Not in the engine's scope, which `close` ends before the PRs are released: until then
      // their sessions, and the builds that hold them, still use their clones.
      stopProtectingClones?.();
    },
    test: {
      sessions,
      poller,
      identities,
      controllers: {
        boundedAckTokens,
        lastCompletedFingerprints,
        reviewRefreshFailing,
        rollupRefreshFailing,
        inFlightReviewRefreshes,
        pendingReviewWaiters,
      },
      sessionIdentities: {
        identityOf: (ref) => bindings.identityOf(ref),
        bind: (ref, identity) => bindings.bind(ref, identity),
        rebind: async (ref, identity) => {
          // As `PUT …/acting` does: its request holds the binding while it rebinds.
          const release = bindings.hold(ref);
          try {
            await bindings.rebind(ref, identity);
          } finally {
            release();
          }
        },
        notice: (ref) => bindings.notice(ref),
        servedBy: (ref) => bindings.servedBy(ref),
        contextOf: (ref) => bindings.contextOf(ref),
        noteRemembered: (window, acting) => bindings.noteRemembered(window, acting),
        incarnationOf: (ref) => bindings.incarnationOf(ref),
        retained: () => ({
          bound: bindings.boundRefs(),
          served: identities.live().flatMap((ctx) => bindings.servedRefs(ctx)),
        }),
        boundDepsOf: (ref) => {
          const served = bindings.servedBy(ref);
          if (served) return boundDepsOf(served);
          const identity = bindings.identityOf(ref) ?? identities.defaultIdentity();
          if (identity) bindings.bind(ref, identity);
          return boundDepsOf(bindings.servedBy(ref) ?? identities.default);
        },
      },
      mergeOps,
      mergeService,
      mergesInFlight,
    },
  };
};
