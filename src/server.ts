import { createHeadPrefetch } from "./headPrefetch.ts";
import { currentProcessReview, nextReviewRevision, processEpoch } from "./processStamps.ts";
import {
  GITHUB_PROVIDER,
  legacyKey,
  legacyKeyAsGivenOfSlug,
  legacyKeyOfSlug,
  refFromLegacyKey,
} from "./providers/github/prKeys.ts";
import { identityKey, userIdOfKey } from "./providers/github/identityKeys.ts";
import { isDeepStrictEqual } from "node:util";
import { NotOwnerError, publishOn, type Ledger } from "./ledger.ts";
import {
  createPrOwners,
  OwnedElsewhereError,
  OwnerBudgetError,
  type PrOwners,
} from "./prOwners.ts";
import { formatScope } from "@purr/scope";
import { changedSymbols, extractChangeBlocks } from "@purr/symbols";
import {
  dueScopes,
  ensureScope,
  hasProvisionalScopes,
  isSettledScope,
  reresolveScopes,
  settleProvisionalAs,
  resolutionOf,
  knownScopeRevs,
  resolvedScopesOf,
  ensureScopeRevs,
  ensureScopes,
  validateScope,
  type ScopeDeps,
  resolvedScope,
  resolvedHeadScope,
  identityOf,
  ScopeNotResolvedError,
  type ResolvedScope,
} from "./scopeResolver.ts";
import { createReadCollector, withReadCollector } from "./readCollector.ts";
import { undoTop } from "./reviewUndo.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, posix } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assetEntry,
  canonicalPrRef,
  canonicalWebOrigin,
  isPlainHttps,
  isUrlShaped,
  isValidLogin,
  parseGithubLink,
} from "@purr/github-refs";
import { camoEligibleHref, createCamoResolver, type CamoResolver } from "./camo.ts";
import { mermaidFrameHeaders } from "@purr/mermaid-frame";
import { createMermaidFrameDocument } from "./mermaidFrameRoute.ts";

import * as git from "./git.ts";
import { terminalSafe } from "./terminalText.ts";
import { bodyOf, responseError, type RouteScope } from "./responseErrors.ts";
import { advanceHistoryGeneration } from "./historyGeneration.ts";
import { parentEntryOf, parentMapOf, type ParentEntry } from "./parentMap.ts";
import * as review from "./review.ts";
import { correspondenceService } from "./correspondenceService.ts";
import { lineBefore, LineBeforeInputError } from "./lineHistory.ts";
import {
  LineHistoryParamError,
  parseLineHistoryParams,
  serveLineHistory,
  type LineHistoryParams,
} from "./lineHistoryRoute.ts";
import type { ProducerSession } from "./lineHistoryProducer.ts";
import type { GitHubSession, LocalSession, Session } from "./review.ts";
import { ensureSignalScopes } from "./changedSinceReview.ts";
import * as marks from "./marks.ts";
import {
  applyCarryOver,
  applyReviewWrite,
  prefetchWriteDiffs,
  reviewKey,
  serialized,
  undoReviewWrite,
  pushViewedForModeFlip,
  BusyError,
  CommittedError,
  type ReviewWrite,
  type ReviewWriteResult,
} from "./reviewWrites.ts";
import {
  createReleasedOperations,
  runAsOperation,
  type OperationOutcome,
  type OperationRegistry,
} from "./operations.ts";
import { planCarryOver, strandedRevisions, type CarryOverEnv } from "./carryOver.ts";
import { computeChecksRollup } from "./checks.ts";
import { createAiConversations, type ConversationOwner } from "./ai/conversations.ts";
import type { Feature } from "./ai/features/feature.ts";
import { AiRefusedError } from "./ai/refusal.ts";
import {
  keyBodyOf,
  providerBodyOf,
  replyBodyOf,
  settingsBodyOf,
  startBodyOf,
  streamTurn,
  vendorBodyOf,
} from "./ai/routes.ts";
import type { AiSettings } from "./ai/settings.ts";
import { createPageSecret, isSecret, openInBrowser, pageLink } from "./pageSecret.ts";
import { BadRequest, requireCommit, requireRange, requireSince } from "./scope.ts";
import { resolveSince, parseSinceScope } from "./range.ts";
import {
  PendingReviewElsewhereError,
  type GitHub,
  type PullRequestListItem,
  type AddReviewThreadInput,
  type PrTarget,
} from "./github.ts";
import {
  actingCandidates,
  createIdentityContexts,
  identityCensus,
  createSessionBindings,
  type IdentityContext,
  type IdentityContexts,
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
import { PURR_OAUTH_CLIENT_ID } from "@purr/constants";
import { CredentialLockBusyError } from "./account/credentialLock.ts";
import { SecretStoreError } from "./account/secrets.ts";
import {
  AccountNotWritableError,
  AccountUnconfirmedError,
  createMutationAttempt,
  runWithMutationAttempt,
  type MutationAttempt,
} from "./githubTransport.ts";
import {
  GitHubApiError,
  GitHubNetworkError,
  isNotFoundOrInaccessible,
  isSamlForbidden,
  RateLimitedError,
  isUnauthorized,
  ssoAuthoriseUrl,
  ssoOrgFromError,
  ssoUrl,
} from "./githubErrors.ts";
import { isNetworkError, type Connectivity } from "./connectivity.ts";
import {
  createCache,
  createDisposerScope,
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  DisposedError,
  registerAccountScoped,
  type Cache,
  type Classified,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";
import type { BaseChangeDeps } from "./baseChange.ts";
import * as attachments from "./attachments.ts";
import * as outbox from "./outbox.ts";
import { createReviewPublisher } from "./reviewPublisher.ts";
import { createMentionableProvider } from "./mentions.ts";
import { loadWellKnownBots } from "./wellKnownBots.ts";
import { createUserProfileProvider } from "./userProfile.ts";
import { createAssetTokens } from "./assetTokens.ts";
import { createSignedTokens } from "./signedTokens.ts";
import { BindingGoneError, guardScopedRead, type ScopedReadGuard } from "./scopedReadGuard.ts";
import {
  asEnableAutoMergeBody,
  asMergeBody,
  createMergeService,
  MERGE_ACK_TIMEOUT_MS,
  MergeDisabledError,
  MergeRefused,
  type MergeService,
  realDelay,
} from "./mergeService.ts";

export { asMergeBody, asEnableAutoMergeBody, MergeDisabledError, MergeRefused };

import * as store from "./state.ts";
import * as uiStateStore from "./uiState.ts";
import {
  storageRoot,
  importLegacy,
  isDefaultHost,
  isManagedCloneDir,
  repoGitDir,
} from "./hostStorage.ts";
import type { ViewedChange, ViewedTarget } from "./viewedSync.ts";
import { getOrCreateAppDispatch, type MergeHold, type ReviewCaches } from "./appDispatch.ts";
import { composeReviewPayload, splitReviewPayload } from "./prLayers.ts";
import { stateActionsOf } from "./prStateActions.ts";
import { createScopeDeps } from "./scopeResolver.ts";
import {
  cacheDir as getCacheDir,
  cloneCachePath,
  createOpenFn,
  createSessionManager,
  isKnownAttachmentRepo,
  isValidRepoSegment,
  LocalCopyGoneError,
  UnmanagedCloneError,
  type BoundDeps,
  type PrRef,
  type SessionEntry,
  type ViewerRefreshOutcome,
  type SessionManager,
} from "./sessions.ts";
import {
  createPrSearcher,
  createRecentsProvider,
  parseScopeParam,
  type CwdOpenPrs,
} from "./search.ts";
import {
  HEAD_SCOPE,
  isPrRev,
  prCommitOf,
  parseScope,
  type PrCommitRef,
  type Scope,
} from "@purr/scope";
import {
  createPrBrowser,
  parseAuthorsParam,
  parseFilterParam,
  parseSortParam,
  parseStateParam,
  type PrBrowser,
} from "./browse.ts";
import { createMergedBrowser, extractBrowseTarget, pickAllBrowseIdentity } from "./browseMerged.ts";
import { createPrIdentityProvider } from "./prIdentity.ts";
import { resolveLaunchTarget } from "./launchTarget.ts";
import {
  locatedPrText,
  parsePrText,
  prTextSubject,
  resolvePrText,
  wiredPrText,
} from "./prResolve.ts";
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
  type AskedPr,
} from "./providers/github/wireKeys.ts";
import * as diffSearch from "./diffSearch.ts";
import {
  findDefinitions,
  type DefinitionLookupDeps,
  type DefinitionRequest,
} from "./definition.ts";
import {
  createRabbitHoleFlowCache,
  traceRabbitHole,
  type RabbitHoleDeps,
  type RabbitHoleRequest,
} from "./rabbitHole.ts";
import { createPoller, defaultIntervalMs, type PrStatus, type QueueObservation } from "./poller.ts";
import type { ObservationHandle, PolledChecks } from "./poller/types.ts";
import {
  createMergeOpStore,
  refOfPrKey,
  type MergeOpStoreOptions,
  type MergeStarter,
} from "./mergeOps.ts";
import { createMergeOpReconciler, type MergeOpReconciler } from "./mergeOpReconciler.ts";
import type { StorageJanitor, GcOptions } from "./storage.ts";
import {
  HISTORY_POLICIES,
  effectiveHistoryPolicy,
  isHistoryPolicy,
  loadPolicy,
} from "./storage.ts";
import type { Deepener } from "./deepen.ts";
import { LaneBusyError } from "./fetchQueue.ts";
import * as sessionCache from "./sessionCache.ts";
import type { SessionCacheDeps } from "./sessionCache.ts";
import { MoveService, StaleScopeError, MoveNotFoundError } from "./moveService.ts";
import { createOutlinesForMoves } from "./outlinesForMoves.ts";
import { OUTLINE_VERSION } from "./symbols/extract.ts";
import { withWriteLease } from "./writeLease.ts";
import {
  HighlightService,
  OutlineUnavailableError,
  type HighlightPriority,
} from "./highlightService.ts";
import { toWireBlobOutline, type ServerBlobOutline } from "./symbols/extract.ts";
import {
  createHighlightSides,
  UnknownHighlightRevError,
  type HighlightKnownRevs,
} from "./highlightSides.ts";
import {
  EventBroker,
  publishCheckAnnotationsUpdated,
  publishFormattingUpdated,
  publishMoveIndexUpdated,
  type PurrEventPayloadMap,
} from "./events.ts";
export { EventBroker, publishCheckAnnotationsUpdated, publishMoveIndexUpdated };
import {
  annotationRollupFor,
  computeCompletedRunsFingerprint,
  createAnnotationsCache,
  hasPendingCheckRun,
  selectAnnotationEvidence,
  type AnnotationsCache,
} from "./annotations.ts";
import { scopeCoverage } from "./coverage.ts";
import type {
  AttachmentPayload,
  AttachmentRequest,
  AuthPayload,
  GhAccountsPayload,
  IdentityPayload,
  SignInPayload,
  BlamePayload,
  DefinitionPayload,
  LineBeforePayload,
  BlobPayload,
  BootPayload,
  BrowsePayload,
  BrowseSource,
  CheckAnnotationsPayload,
  CheckStatusPayload,
  CommentMode,
  CommitChecksPayload,
  CommitDetailPayload,
  CommitView,
  NextCommitPayload,
  ConnectivityPayload,
  DeleteBranchResultPayload,
  DiffResponse,
  DequeueResultPayload,
  DeviceCodeResponsePayload,
  DisableAutoMergeResultPayload,
  EnableAutoMergeResultPayload,
  RebaseStackResultPayload,
  UpdateBranchResultPayload,
  FileSymbolsPayload,
  LineRun,
  GcResult,
  HighlightPayload,
  HistoryPayload,
  NotesPayload,
  MarkBatchRequest,
  MarkBatchResponse,
  MarkChange,
  MarksPayload,
  MarkSingleRequest,
  BlobLinesPayload,
  LineMapPayload,
  MentionablePayload,
  MentionableUser,
  MergeErrorPayload,
  MergeResultPayload,
  MoveComparisonResponse,
  MovesResponse,
  OpenPrResult,
  SearchPrsPayload,
  PrResolveBody,
  PrResolveResult,
  PresenceBody,
  PrActivityPayload,
  PrIdentitiesPayload,
  PrIdentity,
  PrChecksPayload,
  PrGithubState,
  ReviewStatePayload,
  PrInfo,
  PrStatusPayload,
  RangeViewPayload,
  ReactionContent,
  RecentPrsPayload,
  ReviewPayload,
  ReviewedBulkResult,
  ReviewedResult,
  UndoResult,
  SearchResponse,
  SessionPayload,
  Side,
  StoragePayload,
  StoragePolicy,
  UsagePayload,
  SubmitEvent,
  SubmitResult,
  SyncStatusPayload,
  UiStateGlobalResult,
  UiStatePayload,
  UiStatePrResult,
  UiStateSessionResult,
  UserProfilePayload,
  HighlightBulkPayload,
  HighlightSnippetsBody,
  HighlightSnippetsPayload,
  DiffBulkPayload,
  DiffShapePayload,
  PatchPayload,
  MovedSinceReviewPayload,
  WhitespaceModePayload,
  WhitespaceMode,
  DependencyChangesPayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenPayload,
  DependencyScreenRequestItem,
  DescriptionPatchBody,
  DraftBody,
  StateBody,
  DescriptionPatchResult,
  DescriptionPayload,
  RabbitHoleDirection,
  RabbitHolePayload,
  RabbitHoleReturnContext,
  PrActingBody,
  PrForgetRememberedBody,
  ProviderCapabilities,
  ProviderCapability,
  LocalChangeOfferPayload,
  OperationStatus,
  WriteReceipt,
  WriteRefusalCode,
  ArtifactsPayload,
  ArtifactContentPayload,
  AiChosenPayload,
  AiSettingsPayload,
  AiStarted,
  AiTestResult,
} from "@purr/api-types";
import {
  ChangeRefusedError,
  changeKey,
  createChangeDispatch,
  fromProvider,
  LocalProviderError,
  githubChangeRef,
  siblingChangeId,
  type ChangeDispatch,
  type ChangeRef,
  type ChangeRefusal,
  type Resolution,
  resolveClassified,
  wireRef,
  wireRefOrNull,
  type WireRef,
  type ChangeDescription,
  classifiedNeedsAccount,
  kindNeedsAccount,
  GITHUB_PROVIDER_NAME,
  type ChangeId,
  type GitHubChangeId,
  type LocalChangeAddress,
  type LocalChangeId,
  type LocalProviders,
} from "./providers/dispatch.ts";
import {
  createLocalSessions,
  type AdmittedLocalSession,
  LocalChangeNeedsRecoveryError,
  LocalSessionStaleError,
} from "./providers/localSessions.ts";
import {
  committedInLocalState,
  localStateReceipt,
  unresolvedInLocalState,
} from "./providers/local/state.ts";
import { localChangeFiles } from "./providers/local/namespace.ts";
import { pruneRetiredLocalChanges } from "./providers/local/retired.ts";
import { localLocator, locatorProvider } from "./providers/localLocator.ts";
import {
  NO_CAPABILITIES,
  providerCapabilities,
  requireCapability,
  UnsupportedCapabilityError,
  UnservedOperationError,
  type CapabilitySource,
} from "./providers/capabilities.ts";
import { narrowReviewPayload, narrowSavedReviewPayload } from "./providers/narrow.ts";
import { githubChangeOf, githubChangeOperations } from "./providers/github/operations.ts";
import {
  answeredError,
  CommentMisplacedError,
  EmptyReviewError,
  LineOutsideDiffError,
  ReviewAlreadyPendingError,
  OperationRefusedError,
  ReviewBodyRefusedError,
  ThreadNotOnChangeError,
  type ChangeOperations,
  type CommentKind,
  type ChangeReview,
  type ChangeState,
  type HostReviewDecision,
} from "./providers/operations.ts";
import { dependencyChanges } from "./dependencies/changes.ts";
import {
  createInsightService,
  validateInsightQuery,
  type InsightQuery,
  type InsightService,
} from "./dependencies/insight.ts";
import { createOutbound } from "./dependencies/fetch.ts";
import { createTtlCache } from "./dependencies/cache.ts";
import {
  currentWhitespaceMode,
  isWhitespaceMode,
  loadWhitespaceMode,
  setWhitespaceMode,
} from "./whitespaceMode.ts";
import { movedSinceReview } from "./movedSinceReview.ts";
import { ArtifactsUnavailableError, ArtifactVersionGoneError } from "./artifacts/errors.ts";
import { createArtifactService } from "./artifacts/service.ts";
import {
  ARTIFACT_FRAME_EXPIRED_HTML,
  ARTIFACT_FRAME_HEADERS,
  PERMISSIONS_POLICY,
  insertFrameHelper,
  isFrameToken,
  type FrameToken,
} from "./artifacts/frame.ts";
import type { RelationContext } from "./artifacts/summaries.ts";
import { accountIdentities, getUsagePayload, recordDisclosure, setOptOut } from "./usage.ts";
import {
  MAX_DIFF_BULK_PATHS,
  MAX_HIGHLIGHT_BULK_SIDES,
  MAX_HIGHLIGHT_SNIPPETS,
  MAX_HIGHLIGHT_SNIPPETS_CHARS,
  BINDING_INCARNATION_HEADER,
  GLOBAL_AI_ROUTES,
  PAGE_SECRET_HEADER,
  MAX_ASSET_URLS,
  type AssetUrlDisposition,
  type AssetUrlsBody,
  type ContentSource,
  type AssetUrlsPayload,
  type GlobalAssetUrlsBody,
  SERVED_IDENTITY_HEADER,
  SINGLE_WHILE_PENDING_REFUSAL,
  SNAPSHOT_BINDING_ROUTES,
  SNAPSHOT_BOUND_ROUTES,
  SNAPSHOT_SPECIAL_ROUTES,
  commentModes,
  isHeaderSafeId,
  isIdentityTone,
  isThemePref,
  parsePrApiPath,
  PROVIDER_UNREACHABLE_CODE,
  ARTIFACTS_UNAVAILABLE_CODE,
  ARTIFACT_VERSION_GONE_CODE,
  CLIENT_OUTDATED,
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  type DeclaredOperationAnswer,
  type IdentityTone,
  type ThemePref,
} from "@purr/api-types";

export { AuthAccountChangedError, SNAPSHOT_SPECIAL_ROUTES };

const WEB_ROOT = fileURLToPath(new URL("../web/dist/", import.meta.url));

/** The web build's Mermaid frame script, or null when it isn't built. */
const readMermaidFrameScript = async (): Promise<string | null> => {
  try {
    return await readFile(join(WEB_ROOT, "mermaid-frame", "runtime.js"), "utf8");
  } catch {
    return null;
  }
};

const LEGAL_FILES: Record<string, [string, string]> = {
  "EULA.md": ["../legal/EULA.md", "../EULA.md"],
  "PRIVACY.md": ["../legal/PRIVACY.md", "../PRIVACY.md"],
  "THIRD_PARTY_NOTICES.md": [
    "../legal/THIRD_PARTY_NOTICES.md",
    "../dist/notices/THIRD_PARTY_NOTICES.md",
  ],
};

export const resolveLegalFile = async (
  name: string,
  base: string = import.meta.url,
): Promise<Buffer | null> => {
  // Own properties only: names like `constructor` or `__proto__` must miss,
  // not find an inherited property.
  const candidates = Object.hasOwn(LEGAL_FILES, name) ? LEGAL_FILES[name] : undefined;
  if (!candidates) return null;

  for (const rel of candidates) {
    try {
      return await readFile(fileURLToPath(new URL(rel, base)));
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
  }

  return null;
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webmanifest": "application/manifest+json",
};

/** Media types purr serves from PR or comment bytes as themselves: passive images only. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: passive media types set
const PASSIVE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/tiff",
  "image/svg+xml",
]);

/**
 * No script, no subresources, an opaque origin (the policy GitHub's own raw
 * host uses). Bytes from a PR or a comment get it even when opened as a page
 * of their own, so an SVG, or anything else, never runs in purr's origin.
 */
const UNTRUSTED_CONTENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** RFC 8187 ext-value encoding: encodeURIComponent plus the four characters it leaves that attr-char forbids. */
const encodeExtValue = (value: string): string =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Sends bytes that came from a PR or a comment: passive images as themselves, everything else as a download. */
const sendUntrustedBytes = (
  res: ServerResponse,
  buf: Buffer,
  contentType: string,
  cacheControl: string,
  filename: string,
): void => {
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const passive = PASSIVE_MEDIA_TYPES.has(mediaType);
  res.writeHead(200, {
    "content-type": passive ? mediaType : "application/octet-stream",
    ...(passive
      ? {}
      : { "content-disposition": `attachment; filename*=UTF-8''${encodeExtValue(filename)}` }),
    "content-length": buf.length,
    "x-content-type-options": "nosniff",
    "content-security-policy": UNTRUSTED_CONTENT_CSP,
    "cache-control": cacheControl,
  });
  res.end(buf);
};

/** A payload that is not a promise: a promise would serialize as `{}`. */
type Settled<T> = T extends PromiseLike<unknown> ? never : T;

const sendJson = <T>(res: ServerResponse, status: number, payload: Settled<T>): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
};

export { BadRequest };

/** Thrown when a requested resource is not found; mapped to an HTTP 404. */
class NotFound extends Error {}

/**
 * The PR and repository `GET blob` routes' payload: `path` at `resolved`, or,
 * past `git.MAX_BLOB_VIEW_BYTES`, its size and `tooLarge` with no content.
 */
const blobPayloadAt = async (
  dir: string,
  at: { owner: string; repo: string; rev: string; resolved: string; path: string },
): Promise<BlobPayload> => {
  const blob = await git.fileBlobAt(at.resolved, at.path, dir);
  if (!blob) throw new NotFound(`file not found: ${at.path} at ${at.rev}`);
  const head = { owner: at.owner, repo: at.repo, rev: at.rev, oid: at.resolved, path: at.path };
  if (blob.tooLarge) return { ...head, tooLarge: true, size: blob.size };
  return {
    ...head,
    tooLarge: false,
    content: blob.content,
    lines: blob.lines,
    totalLines: blob.totalLines,
    binary: blob.binary,
    size: blob.size,
  };
};

/**
 * Whole-file blame (`all=true`) reads and blames all of `path`: refused past
 * the file view's limit, by the same size check `GET blob` makes.
 */
/** A lines read, with a range too large to send (one enormous line) answered as a 400. */
const linesOrRefuse = async <T>(read: Promise<T>): Promise<T> => {
  try {
    return await read;
  } catch (error) {
    if (error instanceof git.BlobRangeTooLargeError) throw new BadRequest(error.message);
    throw error;
  }
};

const refuseTooLargeForView = async (rev: string, path: string, dir: string): Promise<void> => {
  const sized = await git.viewableBlobAt(rev, path, dir);
  if (sized?.tooLarge) {
    throw new BadRequest(`${path} is too large to blame whole (${sized.size} bytes)`);
  }
};

/** Thrown when an outbox mutation encounters a conflict; mapped to HTTP 409. */
export class OutboxConflictError extends Error {
  constructor(message = "outbox conflict") {
    super(message);
    this.name = "OutboxConflictError";
  }
}

/** Thrown when a request carries an out-of-date snapshot id; mapped to HTTP 409 { code: "snapshot-changed", snapshotId }. */
export class SnapshotChangedError extends Error {
  readonly snapshotId: string;
  constructor(snapshotId: string, message = "snapshot changed") {
    super(message);
    this.name = "SnapshotChangedError";
    this.snapshotId = snapshotId;
  }
}

/** Thrown when move comparison detection is still in flight; mapped to HTTP 409 { pending: true }. */
export class MoveComparisonPendingError extends Error {
  constructor(message = "detection pending") {
    super(message);
    this.name = "MoveComparisonPendingError";
  }
}

/**
 * The one message every not-outboxable-while-offline mutation fails with —
 * a consistent client toast instead of raw gh stderr. Exported for tests.
 */
export const OFFLINE_MESSAGE = "You're offline — GitHub is unreachable";

/** Thrown when a GitHub mutation can't run offline; mapped to an HTTP 503. */
class OfflineError extends Error {
  constructor() {
    super(OFFLINE_MESSAGE);
  }
}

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

/** The retired global asset proxy's path: every request to it answers 410 `retired`. */
const RETIRED_ASSET_PROXY = "/api/asset-proxy";

/** Maximum allowed asset size (25 MiB) to avoid exhausting memory. */
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

/** Overall timeout (30 seconds) covering the asset fetch and body read. */
const ASSET_TIMEOUT_MS = 30_000;

let assetTimeoutMs = ASSET_TIMEOUT_MS;

/** Test hook to override the asset read's timeout. */
export const setAssetTimeoutForTests = (ms: number = ASSET_TIMEOUT_MS): void => {
  assetTimeoutMs = ms;
};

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

/**
 * The hard ceiling on a request body. Sized for the largest legitimate one —
 * a 10MB attachment base64-encodes to ~13.4MB — so a runaway or hostile
 * payload can't grow the buffer unbounded. Attachment size itself is checked
 * on the DECODED bytes in src/attachments.ts.
 */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      // Keep draining instead of throwing straight out of the loop: abandoning
      // a half-read request body makes the client see a socket reset rather
      // than the 400 we're about to send. `resume()` discards the rest without
      // buffering it, so the cap still holds.
      req.resume();
      await new Promise<void>((resolve) => {
        req.once("end", resolve);
        req.once("close", resolve);
        req.once("error", resolve);
      });
      throw new BadRequest("request body is too large");
    }
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body must be valid JSON");
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new BadRequest(`${field} must be a string`);
  return value;
};

/**
 * Validates and normalizes a repo-relative file path from query/request parameters.
 * Strips leading '/' and '.' segments (a git tree lists its paths without either), and rejects
 * empty strings, NUL bytes, and '..' path segments.
 */
export const requireRepoPath = (raw: unknown, name = "path"): string => {
  const str = requireString(raw, name);
  const stripped = str
    .split("/")
    .filter((segment) => segment !== ".")
    .join("/")
    .replace(/^\/+/, "");
  if (stripped.length === 0) {
    throw new BadRequest(`${name} must not be empty`);
  }
  if (stripped.includes("\0") || stripped.split("/").includes("..")) {
    throw new BadRequest(`invalid ${name}: ${stripped}`);
  }
  return stripped;
};

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  return requireString(value, field);
};

const requireNumber = (value: unknown, field: string): number => {
  if (typeof value !== "number") throw new BadRequest(`${field} must be a number`);
  return value;
};

/** Line numbers are positive, finite integers — never NaN, Infinity, or fractional. */
const requirePositiveInteger = (value: unknown, field: string): number => {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number <= 0) {
    throw new BadRequest(`${field} must be a positive integer`);
  }
  return number;
};

const requireBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new BadRequest(`${field} must be a boolean`);
  return value;
};

const requireStringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new BadRequest(`${field} must be an array of strings`);
  }
  return value;
};

const optionalSide = (value: unknown, field: string): Side | undefined => {
  if (value === undefined) return undefined;
  if (value !== "LEFT" && value !== "RIGHT") throw new BadRequest(`${field} must be LEFT or RIGHT`);
  return value;
};

const requireSide = (value: unknown, field: string): Side => {
  if (value !== "LEFT" && value !== "RIGHT") throw new BadRequest(`${field} must be LEFT or RIGHT`);
  return value;
};

const optionalCommentMode = (value: unknown, field: string): CommentMode | undefined => {
  if (value === undefined) return undefined;
  if (value !== "single" && value !== "review") {
    throw new BadRequest(`${field} must be single or review`);
  }
  return value;
};

/** Note names are trimmed, then bounded to keep chips and the panel readable. */
const MAX_NOTE_NAME = 50;

const requireNoteName = (value: unknown, field: string): string => {
  const name = requireString(value, field).trim();
  if (name.length === 0) throw new BadRequest(`${field} must not be empty`);
  if (name.length > MAX_NOTE_NAME) {
    throw new BadRequest(`${field} must be ${MAX_NOTE_NAME} characters or fewer`);
  }
  return name;
};

/** A git blob sha is a 40-character lowercase hex SHA-1 — reject anything else outright. */
const GIT_BLOB_SHA = /^[0-9a-f]{40}$/;

const requireBlobSha = (value: unknown, field: string): string => {
  const sha = requireString(value, field);
  if (!GIT_BLOB_SHA.test(sha)) throw new BadRequest(`${field} must be a 40-character hex sha`);
  return sha;
};

/**
 * The `context` of a reviewed diff: at least 1. Git's edit script is the same
 * at every positive context, but `-U0` first trims the common tail, which can
 * move a change (design 2026-12-09 §4.1), so the pane, the review overlay and
 * the move worker would disagree on which line changed.
 */
const requireContext = (raw: string | null): number => {
  if (raw === null) return 3;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new BadRequest("context must be a positive integer");
  }
  return value;
};

/** The `ws` query param: `ws=hide` asks for the hidden view derived from the shown diff. */
const isWhitespaceHidden = (raw: string | null): boolean => raw === "hide";

export { requireRange, requireSince, requireCommit };

/** The most lines GET .../blame will blame in one request — the gutter
 * affordance only ever asks for one, but a "blame whole file" expand
 * shouldn't be able to spawn `git blame` over an unbounded range. Also the
 * bound on GET .../lines (same `requireLineRange`), which the client mirrors
 * as `MAX_CONTEXT_LINES` (web/src/lib/threadPlacement.ts) so a wider context
 * region is never requested at all — a 400 there would leave a thread with no
 * rows to render under. Keep the two in step. */
const MAX_BLAME_LINES = 2000;

/**
 * A line number sane enough to ever spawn `git blame -L` with — well past
 * any real file's line count, but far short of `Number.MAX_SAFE_INTEGER`.
 * `requirePositiveInteger` alone doesn't reject something like `"1e21"`:
 * `Number.isInteger(1e21)` is true (large round doubles have no fractional
 * part even once they've lost integer precision), and with `from === to`
 * the span check below never fires either — so an unbounded huge value used
 * to sail through validation and land in `git`'s own argv, where the CLI's
 * usage-message text (not purr's own clean 400) became the error body.
 * Rejecting anything past this bound here, close to the git spawn, is
 * narrower than tightening the shared `requirePositiveInteger` for every
 * other caller of it.
 */
const MAX_LINE_NUMBER = 10_000_000;

/** The `from`/`to` query params on GET .../blame: an ordered, bounded, 1-based inclusive range. */
/** The `ignoreRevs` query param on the blame routes: absent or `1` honours
 * `.git-blame-ignore-revs` (GitHub's default), `0` blames plainly. */
export const requireIgnoreRevs = (raw: string | null): boolean => {
  if (raw === null || raw === "1") return true;
  if (raw === "0") return false;
  throw new BadRequest(`ignoreRevs must be 0 or 1, got: ${raw}`);
};

export const requireLineRange = (
  fromRaw: string | null,
  toRaw: string | null,
): { from: number; to: number } => {
  if (fromRaw === null || toRaw === null) throw new BadRequest("from and to are required");
  const from = requirePositiveInteger(Number(fromRaw), "from");
  const to = requirePositiveInteger(Number(toRaw), "to");
  if (from > MAX_LINE_NUMBER || to > MAX_LINE_NUMBER) {
    throw new BadRequest(`from and to must be ${MAX_LINE_NUMBER} or less`);
  }
  if (from > to) throw new BadRequest("from must be less than or equal to to");
  if (to - from + 1 > MAX_BLAME_LINES) {
    throw new BadRequest(`from..to must span ${MAX_BLAME_LINES} lines or fewer`);
  }
  return { from, to };
};

/**
 * The `rev` query param on GET .../blame and GET .../history: absent (or
 * `"head"`) defaults to the session's head; otherwise it must name a commit
 * of THIS pull request — its base, one of its commits, or (for blaming a
 * LEFT/pre-image line of a single-commit or range scope) a known commit's
 * `<oid>^` parent form, which the client's `lib/scope.ts#scopeRevs` produces
 * for exactly that case. Never an arbitrary rev, which would let a client
 * blame content this PR's clone happens to have fetched but has no business
 * exposing here.
 */
const prCommitRefsCacheOf = createWeakOwnerMemo<
  DisposerScope,
  Cache<ReadonlyMap<string, ParentEntry>, PrCommitRef[]>
>((scope) =>
  createWeakCache<ReadonlyMap<string, ParentEntry>, PrCommitRef[]>(
    {
      name: "server-pr-commit-refs",
      invalidation: {
        on: "never",
        why: "immutable commit parent relationships",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
);

/** `rev` as a commit oid, else as any object oid; null when the clone can't resolve it. */
const resolveRev = (dir: string, rev: string): Promise<string | null> => git.resolveRev(rev, dir);
/** `rev`'s commit oid in `dir` (a tag peels to its commit), or null when it names no commit. */
const resolveCommit = async (dir: string, rev: string): Promise<string | null> =>
  (
    await git.gitOrNull(
      ...git.inDir(dir, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]),
    )
  )?.trim() || null;

const asHighlightBulkSides = (body: unknown): { rev: string; path: string }[] => {
  if (!isRecord(body) || !Array.isArray(body.sides)) {
    throw new BadRequest("expected { sides: [{ rev, path }] }");
  }
  if (body.sides.length > MAX_HIGHLIGHT_BULK_SIDES) {
    throw new BadRequest(`at most ${MAX_HIGHLIGHT_BULK_SIDES} sides per request`);
  }
  return (body.sides as unknown[]).map((side) => {
    if (!isRecord(side)) throw new BadRequest("each side must be { rev, path }");
    return {
      rev: requireString(side.rev, "rev"),
      path: requireRepoPath(side.path, "path"),
    };
  });
};

export const asHighlightSnippetsBody = (body: unknown): HighlightSnippetsBody => {
  if (!isRecord(body) || !Array.isArray(body.snippets)) {
    throw new BadRequest("expected { snippets: [{ language, text }] }");
  }
  if (body.snippets.length > MAX_HIGHLIGHT_SNIPPETS) {
    throw new BadRequest(`at most ${MAX_HIGHLIGHT_SNIPPETS} snippets per request`);
  }
  const snippets: { language: string; text: string }[] = [];
  let totalChars = 0;
  for (const item of body.snippets as unknown[]) {
    if (!isRecord(item)) throw new BadRequest("each snippet must be { language, text }");
    const language = requireString(item.language, "language");
    const text = requireString(item.text, "text");
    totalChars += text.length;
    if (totalChars > MAX_HIGHLIGHT_SNIPPETS_CHARS) {
      throw new BadRequest(`at most ${MAX_HIGHLIGHT_SNIPPETS_CHARS} characters per request`);
    }
    snippets.push({ language, text });
  }
  return { snippets };
};

const requestSignal = (res: ServerResponse): AbortSignal => {
  const controller = new AbortController();
  if (res.closed || res.destroyed) {
    controller.abort();
  } else {
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
  }
  return controller.signal;
};

export const prCommitRefsOf = async (session: Session): Promise<PrCommitRef[]> => {
  const map = await parentMapOf(session);
  const scope = review.sessionScopeOf(session);
  const cache = prCommitRefsCacheOf(scope);
  const peeked = cache.peek(map);
  if (peeked) return peeked.value;
  const refs: PrCommitRef[] = [];
  for (const commit of session.pr.commits) {
    refs.push({ oid: commit.oid, parents: (await parentEntryOf(session, commit.oid)).parents });
  }
  cache.put(map, { kind: "ok", value: refs });
  return refs;
};

export const requireKnownRev = async (session: Session, raw: string | null): Promise<string> => {
  if (raw === null || raw === "head") return session.head;
  if (raw === "base") return session.base;
  // The same rule the client's placement asks of the session (@purr/scope).
  if (
    isPrRev(
      { base: session.base, head: session.head, commits: await prCommitRefsOf(session) },
      raw,
      knownScopeRevs(session),
    )
  ) {
    return raw;
  }
  throw new BadRequest("rev must be a commit of this pull request");
};

/**
 * The PR commit a commit-anchored comment is posted at: `raw` (an oid or
 * `<oid>^`) resolved to an oid by `prCommitOf` — the same rule the client's
 * composer asks before offering it — against the PR's commits with git's own
 * parents; null when that is the head itself (an ordinary comment). The PR's
 * base is not a PR commit: GitHub anchors comments at the PR's own commits.
 */
export const resolveAnchorCommit = async (
  session: Session,
  raw: string,
): Promise<string | null> => {
  const oid = prCommitOf(await review.commitShapes(session), raw);
  if (oid === null) throw new BadRequest("commit must be one of this pull request's own commits");
  return oid === session.head ? null : oid;
};

/** The `path` query param on GET .../blame and GET .../history: must name a
 * file this PR actually touched (see `review.isKnownPath`). */
export const requireKnownPath = async (
  entry: Pick<SessionEntry, "commitViews"> & { readonly session: Session },
  raw: string | null,
): Promise<string> => {
  const path = requireRepoPath(raw);
  // Pure path lookup reads no coverage
  if (!(await review.isKnownPath(entry.session, await entry.commitViews("shown"), path))) {
    throw new BadRequest(`path is not part of this pull request: ${path}`);
  }
  return path;
};

export interface ReviewedBody {
  path: string;
  commit?: string;
  reviewed: boolean;
  /** The scope's resolved head the client saw; a mismatch is a 400 and writes nothing. */
  expectedHead: string;
  mode: WhitespaceMode;
}

/** A file check's required `expectedHead`: a non-empty string. */
const requireExpectedHead = (value: unknown): string => {
  const head = requireString(value, "expectedHead");
  if (!head) throw new BadRequest("expectedHead must not be empty");
  return head;
};

const requireMode = (value: unknown): WhitespaceMode => {
  if (!isWhitespaceMode(value)) throw new BadRequest("mode must be 'shown' or 'hidden'");
  return value;
};

/** POST .../reviewed — exported for direct unit-testing of the validation. */
export const asReviewedBody = (body: unknown): ReviewedBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    path: requireRepoPath(body.path, "path"),
    commit: optionalString(body.commit, "commit"),
    reviewed: requireBoolean(body.reviewed, "reviewed"),
    expectedHead: requireExpectedHead(body.expectedHead),
    mode: requireMode(body.mode),
  };
};

interface ReviewedBulkBody {
  paths: string[];
  commit?: string;
  reviewed: boolean;
  /** As `ReviewedBody.expectedHead`. */
  expectedHead: string;
  mode: WhitespaceMode;
}

const asReviewedBulkBody = (body: unknown): ReviewedBulkBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    paths: requireStringArray(body.paths, "paths").map((p) => requireRepoPath(p, "paths")),
    commit: optionalString(body.commit, "commit"),
    reviewed: requireBoolean(body.reviewed, "reviewed"),
    expectedHead: requireExpectedHead(body.expectedHead),
    mode: requireMode(body.mode),
  };
};

/** What every review write's answer reports of the mark write it ran. */
const markWriteFields = (response: MarkBatchResponse) => ({
  snapshotId: response.snapshotId,
  summary: response.summary,
  views: response.views,
  transactionId: response.transactionId,
  blocked: response.blocked,
  committed: response.committed,
  at: response.at,
  epoch: response.epoch,
  undoTop: response.undoTop,
  ...(response.before ? { before: response.before } : {}),
  identities: response.identities,
  mode: response.mode,
});

/**
 * `POST reviewed`'s answer from its mark write's response. A Viewed push to check on is reported
 * only where the provider has reviewed-file marks (`viewedSync`).
 */
const reviewedAnswer = (
  response: MarkBatchResponse,
  path: string,
  viewedSync: boolean,
): ReviewedResult => {
  const file = response.files[0];
  return {
    ...markWriteFields(response),
    path: file?.path ?? path,
    reviewed: file?.reviewed ?? false,
    headChanged: viewedSync && (file?.headChanged ?? false),
  };
};

/** `POST reviewed/bulk`'s answer from its mark write's response, as `reviewedAnswer`. */
const reviewedBulkAnswer = (
  response: MarkBatchResponse,
  viewedSync: boolean,
): ReviewedBulkResult => ({
  ...markWriteFields(response),
  syncPaths: viewedSync ? response.files.filter((f) => f.headChanged).map((f) => f.path) : [],
});

/** POST .../review/undo — exported for direct unit-testing of the validation. */
export const asUndoBody = (body: unknown): { transactionId?: string; mode: WhitespaceMode } => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const mode = requireMode(body.mode);
  if (body.transactionId === undefined) return { mode };
  return { transactionId: requireString(body.transactionId, "transactionId"), mode };
};

/* ------------------------------------------- native-review request bodies
 * Exported for direct unit-testing of the route validation.
 */

/**
 * POST review/comments — a new comment: either a (possibly multi-line) LINE
 * thread, or a whole-file FILE thread (`subjectType: "FILE"`, path only —
 * no line/side/startLine/startSide at all). `mode` mirrors GitHub's own
 * composer choice ("review", the default, joins the viewer's pending
 * review; "single" posts immediately as its own review, which GitHub only
 * allows while the viewer has no pending review — see `CommentMode`) and crosses freely with `subjectType`: a file-level
 * single comment is expressible too — REST's create-review-comment takes
 * `subject_type: file` with `line` omitted (verified via GitHub's REST API
 * docs), same shape `github.createSingleComment` now sends.
 */
export type ReviewCommentBody =
  | { path: string; subjectType: "FILE"; body: string; mode?: CommentMode }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side?: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
      mode?: CommentMode;
      /**
       * An earlier PR commit to anchor at, for content that does not survive
       * to head (see src/commitAnchor.ts): `line`/`side` are then numbered in
       * that commit's base...commit diff. A commit oid or `<oid>^`.
       */
      commit?: string;
    };

const optionalFileSubjectType = (value: unknown): "FILE" | undefined => {
  if (value === undefined) return undefined;
  if (value !== "FILE") throw new BadRequest("subjectType must be FILE");
  return "FILE";
};

export const asReviewCommentBody = (body: unknown): ReviewCommentBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const subjectType = optionalFileSubjectType(body.subjectType);
  const path = requireRepoPath(body.path, "path");
  const text = requireString(body.body, "body");
  const mode = optionalCommentMode(body.mode, "mode");
  if (subjectType === "FILE") {
    // File-level threads anchor to the whole file: line/side/startLine/
    // startSide have no meaning there, and GitHub's own mutation rejects
    // them alongside subjectType FILE — reject up front with a clearer
    // message instead of surfacing gh's error.
    if (
      body.line !== undefined ||
      body.side !== undefined ||
      body.startLine !== undefined ||
      body.startSide !== undefined ||
      body.commit !== undefined
    ) {
      throw new BadRequest(
        "a file-level comment may not include line, side, startLine, startSide, or commit",
      );
    }
    return { path, subjectType: "FILE", body: text, mode };
  }
  const parsed: {
    path: string;
    subjectType: "LINE";
    line: number;
    side?: Side;
    startLine?: number;
    startSide?: Side;
    body: string;
    mode?: CommentMode;
    commit?: string;
  } = {
    path,
    subjectType: "LINE",
    line: requirePositiveInteger(body.line, "line"),
    side: optionalSide(body.side, "side"),
    startSide: optionalSide(body.startSide, "startSide"),
    body: text,
    mode,
  };
  const commit = optionalString(body.commit, "commit");
  if (commit !== undefined) parsed.commit = commit;
  if (body.startLine !== undefined) {
    parsed.startLine = requirePositiveInteger(body.startLine, "startLine");
    // GitHub requires a strictly increasing range when start and end sit on the
    // same side; cross-side LEFT -> RIGHT ranges may have startLine >= line.
    const endSide = parsed.side ?? "RIGHT";
    const startSide = parsed.startSide ?? endSide;
    if (startSide === endSide && parsed.startLine >= parsed.line) {
      throw new BadRequest("startLine must be less than line");
    }
  }
  return parsed;
};

/** PATCH review/comments — edit one pending (or own) comment by node id. */
export interface CommentEditBody {
  id: string;
  body: string;
  /** The body the edit was made from; a comment that has changed since is refused. */
  base?: string;
}

export const asCommentEditBody = (body: unknown): CommentEditBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.base !== undefined && typeof body.base !== "string") {
    throw new BadRequest("expected string property 'base'");
  }
  return {
    id: requireString(body.id, "id"),
    body: requireString(body.body, "body"),
    ...(body.base !== undefined ? { base: body.base } : {}),
  };
};

export type DescriptionBody = DescriptionPatchBody;

export const asDescriptionBody = (body: unknown): DescriptionBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (typeof body.body !== "string") throw new BadRequest("expected string property 'body'");
  if (body.base !== undefined && typeof body.base !== "string") {
    throw new BadRequest("expected string property 'base'");
  }
  return { body: body.body, ...(body.base !== undefined ? { base: body.base } : {}) };
};

/** Thrown when PATCH review/description detects that the description changed on GitHub; mapped to HTTP 409. */
export class DescriptionConflictError extends Error {
  readonly current: string;
  readonly code = "description-changed";
  readonly stamp?: { epoch: number; revision: number };
  constructor(current: string, stamp?: { epoch: number; revision: number }) {
    super("description changed");
    this.name = "DescriptionConflictError";
    this.current = current;
    this.stamp = stamp;
  }
}

export const normalizeLineEndings = (s: string): string => s.replace(/\r\n/g, "\n");

/** A comment or review-body edit made from a body that has changed since (409 `comment-changed`). */
export class CommentConflictError extends Error {
  readonly current: string;
  readonly code = "comment-changed";
  constructor(current: string) {
    super("This comment changed since it was loaded");
    this.name = "CommentConflictError";
    this.current = current;
  }
}

/**
 * Refuses an edit of comment `id` made from `base` when its body is no longer `base`.
 * Best-effort: an edit landing between this read and the write is still overwritten, as on
 * GitHub's own page (no provider offers a conditional comment write).
 */
const refuseStaleComment = async (
  change: Pick<ChangeOperations, "commentBody">,
  kind: CommentKind,
  id: string,
  base: string | undefined,
): Promise<void> => {
  if (base === undefined) return;
  const current = await change.commentBody(kind, id);
  if (normalizeLineEndings(current) !== normalizeLineEndings(base)) {
    throw new CommentConflictError(current);
  }
};

/** DELETE review/comments — delete one comment by node id. */
export interface CommentDeleteBody {
  id: string;
}

export const asCommentDeleteBody = (body: unknown): CommentDeleteBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { id: requireString(body.id, "id") };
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

/** POST review/replies — reply to a thread by node id. */
export interface ThreadReplyBody {
  threadId: string;
  body: string;
}

export const asThreadReplyBody = (body: unknown): ThreadReplyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    threadId: requireString(body.threadId, "threadId"),
    body: requireString(body.body, "body"),
  };
};

/** POST review/resolve and review/unresolve. */
export interface ThreadBody {
  threadId: string;
}

export const asThreadBody = (body: unknown): ThreadBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { threadId: requireString(body.threadId, "threadId") };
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
 * standard 400-before-503 ordering (see the error-mapping comment on the
 * server's catch-all): a bad login is wrong whether or not GitHub is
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

const REACTION_CONTENTS: readonly ReactionContent[] = [
  "THUMBS_UP",
  "THUMBS_DOWN",
  "LAUGH",
  "HOORAY",
  "CONFUSED",
  "HEART",
  "ROCKET",
  "EYES",
];

const requireReaction = (value: unknown, field: string): ReactionContent => {
  const found = REACTION_CONTENTS.find((content) => content === value);
  if (found) return found;
  throw new BadRequest(`${field} must be one of ${REACTION_CONTENTS.join(", ")}`);
};

/** POST review/reactions — toggle a reaction on any comment by node id. */
export interface ReactionBody {
  subjectId: string;
  content: ReactionContent;
  remove: boolean;
}

export const asReactionBody = (body: unknown): ReactionBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    subjectId: requireString(body.subjectId, "subjectId"),
    content: requireReaction(body.content, "content"),
    remove: body.remove === undefined ? false : requireBoolean(body.remove, "remove"),
  };
};

/** POST review/body — the pending review's overall body. */
export interface ReviewBodyBody {
  body?: string;
}

export const asReviewBodyBody = (body: unknown): ReviewBodyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { body: optionalString(body.body, "body") };
};

/** POST review/conversation — a top-level PR conversation comment. */
export interface ConversationBody {
  body: string;
}

export const asConversationBody = (body: unknown): ConversationBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { body: requireString(body.body, "body") };
};

export interface SubmitBody {
  event: SubmitEvent;
  body?: string;
}

const requireSubmitEvent = (value: unknown, field: string): SubmitEvent => {
  if (value !== "COMMENT" && value !== "APPROVE" && value !== "REQUEST_CHANGES") {
    throw new BadRequest(`${field} must be one of COMMENT, APPROVE, REQUEST_CHANGES`);
  }
  return value;
};

export const asSubmitBody = (body: unknown): SubmitBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    event: requireSubmitEvent(body.event, "event"),
    body: optionalString(body.body, "body"),
  };
};

const sameLogin = (a: string | null | undefined, b: string | null | undefined): boolean =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase();

/**
 * Why the given review event is unavailable, or null when allowed. GitHub answers
 * self-approval / self-request-changes with HTTP 422, so the API rejects it upfront
 * with a clear explanation before any pending review is created or submitted.
 *
 * This MUST stay the same rule as the client's eventBlockedReason (web/src/lib/selfReview.ts).
 * An unknown viewer leaves all events enabled. A bot author is never the viewer.
 */
export const eventBlockedReason = (
  viewerLogin: string | null | undefined,
  authorLogin: string | undefined,
  event: SubmitEvent,
  authorIsBot?: boolean,
): string | null => {
  if (event === "COMMENT") return null;
  if (authorIsBot) return null;
  if (!viewerLogin || !authorLogin) return null;
  if (sameLogin(viewerLogin, authorLogin)) {
    return `GitHub does not allow ${
      event === "APPROVE" ? "approving" : "requesting changes on"
    } your own pull request. Leave a comment review instead.`;
  }
  return null;
};

/** POST .../notes — a new line note. */
export interface NoteCreateBody {
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
}

export const asNoteCreateBody = (body: unknown): NoteCreateBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    blobSha: requireBlobSha(body.blobSha, "blobSha"),
    line: requirePositiveInteger(body.line, "line"),
    side: requireSide(body.side, "side"),
    name: requireNoteName(body.name, "name"),
    note: optionalString(body.note, "note"),
  };
};

/** PATCH .../notes/:id — rename and/or update a note's body. */
export interface NotePatchBody {
  name?: string;
  note?: string;
}

export const asNotePatchBody = (body: unknown): NotePatchBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.name === undefined && body.note === undefined) {
    throw new BadRequest("name or note must be provided");
  }
  return {
    ...(body.name === undefined ? {} : { name: requireNoteName(body.name, "name") }),
    ...(body.note === undefined ? {} : { note: optionalString(body.note, "note") }),
  };
};

const MAX_MARK_CHANGES = 1000;

export const asMarkChange = (item: unknown, index?: number): MarkChange => {
  const prefix = index !== undefined ? `changes[${index}].` : "";
  if (!isRecord(item)) throw new BadRequest(`${prefix}must be an object`);
  const path = requireRepoPath(item.path, `${prefix}path`);
  const side = requireSide(item.side, `${prefix}side`);
  const start = requirePositiveInteger(item.start, `${prefix}start`);
  const end = requirePositiveInteger(item.end, `${prefix}end`);
  if (start > MAX_LINE_NUMBER || end > MAX_LINE_NUMBER) {
    throw new BadRequest(`${prefix}start and end must be ${MAX_LINE_NUMBER} or less`);
  }
  if (start > end) {
    throw new BadRequest(`${prefix}start must be <= end`);
  }
  const on = requireBoolean(item.on, `${prefix}on`);
  return { path, side, start, end, on };
};

export const asMarkBatchBody = (body: unknown): MarkBatchRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const expectedBase = requireString(body.expectedBase, "expectedBase");
  const expectedHead = requireString(body.expectedHead, "expectedHead");
  if (!expectedBase || !expectedHead) {
    throw new BadRequest("expectedBase and expectedHead must not be empty");
  }
  const scope = optionalString(body.scope, "scope");
  const mode = requireMode(body.mode);

  const hasChanges = "changes" in body;
  const hasFiles = "files" in body;
  const hasNames = "names" in body;

  if (!hasChanges && !hasFiles && !hasNames) {
    throw new BadRequest("batch must name at least one of changes, files, names");
  }

  let changes: MarkChange[] | undefined;
  if (hasChanges) {
    if (!Array.isArray(body.changes)) {
      throw new BadRequest("changes must be an array");
    }
    if (!hasFiles && !hasNames && body.changes.length === 0) {
      throw new BadRequest("changes must not be empty");
    }
    if (body.changes.length > MAX_MARK_CHANGES) {
      throw new BadRequest(`changes must not exceed ${MAX_MARK_CHANGES} entries`);
    }

    changes = [];
    for (let i = 0; i < body.changes.length; i++) {
      changes.push(asMarkChange(body.changes[i], i));
    }

    // Reject contradictory overlapping on/off operations in one batch
    for (let i = 0; i < changes.length; i++) {
      for (let j = i + 1; j < changes.length; j++) {
        const c1 = changes[i]!;
        const c2 = changes[j]!;
        if (c1.path === c2.path && c1.side === c2.side) {
          const overlaps = Math.max(c1.start, c2.start) <= Math.min(c1.end, c2.end);
          if (overlaps && c1.on !== c2.on) {
            throw new BadRequest(
              `changes contain contradictory overlapping operations on ${c1.path} (${c1.side}:${c1.start}..${c1.end})`,
            );
          }
        }
      }
    }
  }

  let files: { path: string; reviewed: boolean }[] | undefined;
  if (hasFiles) {
    if (!Array.isArray(body.files)) {
      throw new BadRequest("files must be an array");
    }
    files = [];
    for (let i = 0; i < body.files.length; i++) {
      const item = body.files[i];
      if (!isRecord(item)) throw new BadRequest(`files[${i}] must be an object`);
      const path = requireRepoPath(item.path, `files[${i}].path`);
      const reviewed = requireBoolean(item.reviewed, `files[${i}].reviewed`);
      files.push({ path, reviewed });
    }
  }

  let names: { path: string }[] | undefined;
  if (hasNames) {
    if (!Array.isArray(body.names)) {
      throw new BadRequest("names must be an array");
    }
    names = [];
    for (let i = 0; i < body.names.length; i++) {
      const item = body.names[i];
      if (!isRecord(item)) throw new BadRequest(`names[${i}] must be an object`);
      const path = requireRepoPath(item.path, `names[${i}].path`);
      names.push({ path });
    }
  }

  return {
    expectedBase,
    expectedHead,
    ...(scope ? { scope } : {}),
    changes: changes ?? [],
    ...(files ? { files } : {}),
    ...(names ? { names } : {}),
    mode,
  };
};

export const asMarkBody = (body: unknown): MarkSingleRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const expectedBase = requireString(body.expectedBase, "expectedBase");
  const expectedHead = requireString(body.expectedHead, "expectedHead");
  if (!expectedBase || !expectedHead) {
    throw new BadRequest("expectedBase and expectedHead must not be empty");
  }
  const scope = optionalString(body.scope, "scope");
  const mode = requireMode(body.mode);
  const change = asMarkChange(body);

  return {
    expectedBase,
    expectedHead,
    ...(scope ? { scope } : {}),
    ...change,
    mode,
  };
};

/**
 * A durable-UI-state patch body. Validation (shape, key names, size caps) lives
 * in src/uiState.ts so it is testable without HTTP; this maps its refusal to the
 * same 400 every other malformed body gets.
 */
const asUiStatePatch = (body: unknown): uiStateStore.PatchCheck & { ok: true } => {
  const checked = uiStateStore.validatePatch(body);
  // Only a FATAL problem 400s — a non-object body, or one over the whole-patch
  // caps. Individual bad keys ride along in `checked.rejected` and are reported
  // to the client without costing their siblings (see `validatePatch`).
  if (!checked.ok) throw new BadRequest(checked.error);
  return checked;
};

const asWhitespaceModeBody = (body: unknown): WhitespaceModePayload => {
  if (!isRecord(body) || !isWhitespaceMode(body.mode)) {
    throw new BadRequest('mode must be "shown" or "hidden"');
  }
  return { mode: body.mode };
};

/** The `rejected` map for a response, omitted entirely when nothing was refused. */
const rejectedKeys = (
  ...maps: readonly Record<string, string>[]
): { rejected?: Record<string, string> } => {
  const rejected: Record<string, string> = {};
  for (const map of maps) for (const [key, reason] of Object.entries(map)) rejected[key] = reason;
  return Object.keys(rejected).length === 0 ? {} : { rejected };
};

/**
 * Failure texts that name the SUBJECT as the problem, not the connection: the PR
 * or its ref is gone, or GitHub will not resolve it.
 *
 * These need their own status because the client cannot tell them apart from a
 * server fault otherwise. `connectivity.ts` classifies gh/git stderr as `network`
 * or `api`, and everything `api` fell through to a generic 500 — so a deleted PR
 * (`git fetch` answering "couldn't find remote ref", or gh answering "Could not
 * resolve to a PullRequest") looked exactly like an expired token or a GitHub 502.
 * The client treats 5xx as transient, correctly, which meant a deleted PR rendered
 * "GitHub is unreachable — retry once you're back online" and sat there forever:
 * the escape hatch never fired, and the Try again button could never work.
 *
 * A 404 says what is true — this PR cannot be opened — and carries the real git/gh
 * message, so the client closes the tab and reports the actual reason.
 */
const SUBJECT_MISSING_PATTERNS = [
  "couldn't find remote ref",
  "could not find remote ref",
  "unknown revision or path not in the working tree",
  "did not match any file(s) known to git",
  "not a valid object name",
  "bad object",
];

/**
 * Whether a gh/git failure says the thing being asked for does not exist, rather
 * than that GitHub could not be reached. Exported for tests.
 */
export const isSubjectMissingError = (error: unknown): boolean => {
  if (isNotFoundOrInaccessible(error)) return true;
  const text = [
    isRecord(error) && "stderr" in error ? (stringifyStderr(error.stderr) ?? "") : "",
    error instanceof Error ? error.message : "",
  ]
    .join("\n")
    .toLowerCase();
  return SUBJECT_MISSING_PATTERNS.some((pattern) => text.includes(pattern));
};

/** A failed child's error carries `stderr` as a string or Buffer; other shapes aren't stringified. */
const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

/**
 * Whether `hostname` is one of the addresses that actually mean "this
 * machine, over loopback" — `localhost`, `127.0.0.0/8`, or `::1`.
 */
const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(lower);
};

/** The bare hostname out of a `Host`-header-shaped `host[:port]` (or `[ipv6]:port`) string, or `null` if it doesn't parse. */
const hostnameOf = (hostHeader: string): string | null => {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return null;
  }
};

/**
 * The server binds loopback on a random port, but any web page can still fire
 * no-preflight requests at it — including via DNS rebinding, where a page
 * served from a hostname the ATTACKER controls gets that hostname resolved to
 * 127.0.0.1, and the browser's own `Host`/`Origin` headers then legitimately
 * agree with each other on that attacker hostname. Comparing `Origin` against
 * `Host` alone (this guard's previous form) is blind to that exact attack: the
 * two headers agree with each other, just not with anything actually local. So
 * BOTH must independently resolve to a loopback address before the
 * Origin-equals-Host check even runs — that second check is still needed too,
 * since it's what stops one loopback app on a different port from posting to
 * this one. Requests with no `Origin` (same-origin navigations, curl, the
 * CLI) skip only that second check; `Host` itself is never exempt.
 */
const isSameOrigin = (
  originHeader: string | undefined,
  hostHeader: string | undefined,
): boolean => {
  const hostname = hostHeader ? hostnameOf(hostHeader) : null;
  if (!hostname || !isLoopbackHostname(hostname)) return false;
  if (!originHeader) return true;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  return isLoopbackHostname(origin.hostname) && origin.host === hostHeader;
};

/**
 * Browsers send no Origin on cross-site <img> and other no-cors GETs, and
 * PR-scoped GETs clone, fetch and poll, so /api requests also need the fetch
 * metadata check: anything but same-origin or a user's own navigation ("none")
 * is refused. A missing header (curl, tests, old browsers) behaves as before.
 */
const isCrossSiteApiFetch = (secFetchSite: string | undefined, pathname: string): boolean => {
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return false;
  if (!secFetchSite) return false;
  const site = secFetchSite.trim().toLowerCase();
  return site !== "same-origin" && site !== "none";
};

/**
 * `'sha256-…'` sources for every inline `<script>` in a document.
 *
 * The HTML parser normalizes CRLF and lone CR to LF before the browser hashes
 * an inline script, and accepts trailing whitespace in `</script >`.
 * Normalizing newlines and accepting `<\/script\s*>` ensures the generated CSP
 * hashes match the browser's script-src evaluation.
 */
export const inlineScriptHashes = (html: string): string[] =>
  [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((match) => {
    const text = (match[1] ?? "").replace(/\r\n?/g, "\n");
    return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
  });

/**
 * The app's own policy. Scripts only from purr itself (plus the exact inline
 * pre-paint script), no plugins, no framing, no form posts, and network calls
 * only back to purr. Images may come from anywhere over http(s), as comment
 * images do on GitHub; inline styles stay allowed for React `style` props.
 */
export const appCsp = (html: string): string =>
  [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes(html).join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    "connect-src 'self'",
    // HTML artifacts' frame documents, served by purr itself (`artifact-frame/:token`). This is
    // also the wall against an artifact frame navigating itself to an external page (spec §5.6):
    // browsers check a child frame's every navigation against it, so a late or mid-parse
    // navigation the frame's second-`load` guard never sees is still refused. Never widen it.
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

const safeHtmlAttrToken = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9-]+$/i.test(value) ? value : null;

const storedPrepaintAttrs = (shell?: "desktop"): string => {
  const global = uiStateStore.load(uiStateStore.instanceKey(shell)).global;
  const pairs: readonly [string, unknown][] = [
    ["data-stored-theme", global.theme],
    ["data-stored-light-theme", global.lightTheme],
    ["data-stored-dark-theme", global.darkTheme],
    ["data-stored-color-vision", global.colorVision],
    ["data-stored-intraline", global.intralineStyle],
  ];
  let attrs = "";
  for (const [attr, raw] of pairs) {
    const token = safeHtmlAttrToken(raw);
    if (token) attrs += ` ${attr}="${token}"`;
  }
  return attrs;
};

const serveStatic = async (
  res: ServerResponse,
  pathname: string,
  shell?: "desktop",
  shellPlatform: NodeJS.Platform = process.platform,
): Promise<void> => {
  const relative = normalize(pathname === "/" ? "index.html" : pathname.slice(1));
  if (relative.startsWith("..")) return sendJson(res, 403, { error: "forbidden" });
  try {
    let body = await readFile(join(WEB_ROOT, relative));
    const headers: Record<string, string> = {
      "content-type": MIME[extname(relative)] ?? "application/octet-stream",
    };
    if (relative === "index.html") {
      let text = body.toString("utf-8");
      const shellAttrs =
        shell === "desktop"
          ? ` data-shell="desktop"${shellPlatform === "darwin" ? ' data-platform="macos"' : ""}`
          : "";
      const htmlAttrs = `${shellAttrs}${storedPrepaintAttrs(shell)}`;
      if (htmlAttrs) {
        text = text.replace("<html", `<html${htmlAttrs}`);
        body = Buffer.from(text);
      }
      headers["content-security-policy"] = appCsp(text);
      headers["referrer-policy"] = "no-referrer";
    }
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
};

/** A change's state as the wire spells it. */
const WIRE_STATES: Readonly<Record<ChangeState, PrGithubState>> = {
  open: "OPEN",
  closed: "CLOSED",
  merged: "MERGED",
};

const WIRE_DECISIONS: Readonly<
  Record<NonNullable<HostReviewDecision>, NonNullable<ReviewStatePayload["githubDecision"]>>
> = {
  approved: "APPROVED",
  "changes-requested": "CHANGES_REQUESTED",
  "review-required": "REVIEW_REQUIRED",
};

/** A change's review state as the wire spells it, the host's decision in its wire field. */
const wireReview = ({ decision, hostDecision, ...rest }: ChangeReview): ReviewStatePayload => ({
  decision,
  githubDecision: hostDecision === null ? null : WIRE_DECISIONS[hostDecision],
  ...rest,
});

/** The subset of `Session.pr` the client reads. */
export const prInfo = (session: Session): PrInfo => ({
  number: session.pr.number,
  title: session.pr.title,
  body: session.pr.body,
  url: session.pr.url,
  author: session.pr.author?.login,
  // The author's kind whenever it is known (a person's `false` too, so a person whose login
  // matches a catalog App keeps a personal link); omitted while unknown (a legacy stored
  // author without it), and `authorUrl` only for a bot the provider gave one for.
  ...(typeof session.pr.author?.isBot === "boolean"
    ? { authorIsBot: session.pr.author.isBot }
    : {}),
  ...(session.pr.author?.isBot && session.pr.author.url !== undefined
    ? { authorUrl: session.pr.author.url }
    : {}),
  baseRefName: session.pr.baseBranch,
  headRefName: session.pr.headBranch,
  isDraft: session.pr.draft ?? false,
  ...(session.pr.viewerCanUpdate === undefined
    ? {}
    : { viewerCanUpdate: session.pr.viewerCanUpdate }),
  state: WIRE_STATES[session.pr.state],
  additions: session.pr.additions,
  deletions: session.pr.deletions,
  // Seeds the header's chip/pill with what the session build already read; the poller's own
  // `GET checks` (below) refreshes it afterward on its 60s tick.
  checks: session.pr.checks,
  review: wireReview(session.pr.review),
  lifecycle: session.pr.lifecycle,
  assignees: session.pr.assignees,
});

/**
 * A change's checks, review, lifecycle and state as its session last read them: what a change
 * no poller tracks (a local one) answers where GitHub's answers its poller's observation.
 */
const sessionChecks = (session: Session): PolledChecks => ({
  checks: session.pr.checks,
  headOid: session.head,
  review: wireReview(session.pr.review),
  lifecycle: session.pr.lifecycle,
  prState: WIRE_STATES[session.pr.state],
  isDraft: session.pr.draft ?? false,
  assignees: session.pr.assignees,
});

const sessionPayloadOf = async (
  session: Session,
  commitViewsFn: (mode: WhitespaceMode) => Promise<CommitView[]>,
  mode: WhitespaceMode,
): Promise<
  Omit<SessionPayload, "stamp" | "ref" | "capabilities" | "connection" | "statusPolled">
> => {
  const collector = createReadCollector();
  return withReadCollector(collector, async () => {
    const commits = await commitViewsFn(mode);
    const headFiles = await review.headView(session, mode);
    const summary = await review.summary(session, mode);
    const churn = await review.churnBreakdown(session);
    const headIdentity = resolutionOf(resolvedHeadScope(session));
    const commitIdentities: Record<string, string> = {};
    for (const c of commits) {
      commitIdentities[c.oid] = resolutionOf(
        await resolvedScope(session, { kind: "commit", oid: c.oid }),
      );
    }
    const complete = !collector.incomplete;
    const top = undoTop(reviewKey(session));
    return {
      snapshotId: session.snapshotId,
      repo: session.repo,
      base: session.base,
      head: session.head,
      pr: prInfo(session),
      commits,
      commitsLoading: session.commitsPaging === "loading",
      commitsTotal: session.pr.totalCommits ?? commits.length,
      headFiles,
      summary,
      churn,
      sinceRevs: [...knownScopeRevs(session)],
      // `undefined` (never successfully looked up) reads the same to the client as
      // "no prior review": the scope simply isn't offered.
      lastReview: session.lastReview ?? null,
      // Same lookup, same `undefined`-reads-as-null convention: the reviewer
      // pill falls back to its viewer-less wording.
      viewerLogin: session.viewerLogin ?? null,
      // A session built by hand (a test double) carries no snapshot; read that as
      // an unmanaged, complete clone — the state that offers no download action
      // and annotates nothing.
      clone: session.clone ?? { managed: false, history: "full" },
      identities: { head: headIdentity, commits: commitIdentities },
      complete,
      undoTop: top,
      mode,
    };
  });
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
 * One entry per PR the user has discarded a pending review on — bounded in
 * practice: an entry is pruned by `isRecentPendingDiscard` as soon as it's
 * read past the window, and any actively-reviewed PR is read constantly.
 */
/** Records that WE just discarded the pending review for `key` (a PR). */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: fallback pending comment discards
const fallbackPendingDiscards = new Map<string, number>();

export const recordPendingDiscard = (
  key: string,
  now: number = Date.now(),
  discards: Map<string, number> = fallbackPendingDiscards,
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
  key: string,
  now: number = Date.now(),
  discards: Map<string, number> = fallbackPendingDiscards,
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
  key: string,
  now: number = Date.now(),
  discards: Map<string, number> = fallbackPendingDiscards,
): ReviewPayload =>
  isRecentPendingDiscard(key, now, discards) ? dropStalePendingComments(payload) : payload;

/** Per-PR key for pending-review discard bookkeeping. */
const prKey = (session: GitHubSession): string => legacyKeyOfSlug(session.repo, session.pr.number);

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
const EMPTY_REVIEW: ReviewPayload = { pending: null, threads: [], conversation: [], timeline: [] };

export const outboxStoreFor = (sessionOrHost?: GitHubSession | string): string => {
  if (typeof sessionOrHost === "string") {
    return storageRoot("state", sessionOrHost);
  }
  const host = sessionOrHost?.account?.host().host ?? "github.com";
  return storageRoot("state", host);
};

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
 * say so instead of presenting stale data as fresh. `signedIn` is the server's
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
    currentProcessReview(adopted ?? storedReview(session, reviews) ?? EMPTY_REVIEW),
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

/** The review workflow's operations on `session`'s change, through `gh` (its serving client). */
const changeOperationsOf = (
  session: GitHubSession,
  gh: GitHub,
  capabilities: ProviderCapabilities,
): ChangeOperations =>
  githubChangeOperations(gh, githubChangeOf(session), capabilities, (commit, path, side, line) =>
    review.commitDiffPosition(session, commit, path, side, line),
  );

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
    pendingDiscards?: Map<string, number>;
    mergeOutbox?: boolean;
    /** The server's signed-in owners (see `offlineReviewPayload`). */
    signedIn: SignedInSet;
    /** What the PR's provider supports. */
    capabilities: ProviderCapabilities;
  },
): Promise<ReviewPayload> => {
  const gh = deps.github;
  const conn = deps.connectivity;
  const reviews = deps.reviews;
  const discards = deps.pendingDiscards ?? fallbackPendingDiscards;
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
    ? reconcilePendingComments(payload, prKey(session), undefined, discards)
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

/** `/api/user/:login` — the hovercard route shape, not PR-scoped. */
const USER_PATH = /^\/api\/user\/([^/]+)$/;
/** `GET /api/pr/<change>/asset/:token`: an asset read through a URL minted for the PR. */
const ASSET_TAIL = /^asset\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
/** `GET /api/pr/<change>/artifact-frame/:token`: an HTML artifact's sandboxed frame document. */
const ARTIFACT_FRAME_TAIL = /^artifact-frame\/([A-Za-z0-9_.-]{1,2048})$/;
/** A local change's frame tokens' incarnation: it has no binding. */
const LOCAL_FRAME_INCARNATION = "local";
/** `GET /api/pr/<change>/artifacts/:key/content`: one artifact version's content. */
const ARTIFACT_CONTENT_TAIL = /^artifacts\/([0-9A-Za-z_-]{1,64})\/content$/;
/** The same tail where it ends a request's path. */
const ARTIFACT_CONTENT_PATH_END = /\/artifacts\/([0-9A-Za-z_-]{1,64})\/content$/;
/** An artifact version's fingerprint, as the server mints it (`artifactFingerprint`). */
const ARTIFACT_FINGERPRINT = /^[A-Za-z0-9_-]{22}$/;
/**
 * A scoped read's bytes (a minted asset, a raw file): never stored, so every reuse asks again and
 * its binding is checked again. Nothing here can tell whether the bytes behind a mutable asset
 * URL changed, so no validator stands in for that.
 */
const SCOPED_BYTES_CACHE = "private, no-store";
/** A raw file's bytes at a commit, read for no binding: they never change. */
const IMMUTABLE_BYTES_CACHE = "private, immutable, max-age=31536000";
/** `…/repo/:owner/:repo/<tail>`: a repo route's read (`REPOS_PATH`), scoped to a change. */
const REPO_TAIL = /^repo\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

/**
 * A scoped repo read's repository and route tail, from its `REPO_TAIL` match: refused unless the
 * repository is the change's own (`display`), so a change never reads another repository.
 */
const scopedRepoRead = (
  [, ownerRaw = "", repoRaw = "", tail = ""]: readonly string[],
  display: { owner: string; repo: string },
): { owner: string; repo: string; tail: string } => {
  const owner = ownerRaw.toLowerCase();
  const repo = repoRaw.toLowerCase();
  if (owner !== display.owner.toLowerCase() || repo !== display.repo.toLowerCase()) {
    throw new BadRequest(`${ownerRaw}/${repoRaw} is not this change's repository`, "repo-mismatch");
  }
  return { owner, repo, tail };
};

/** `GET …/review/ops/<id>`: a write operation's recorded outcome. */
const OP_ID_TAIL = /^review\/ops\/([^/]+)$/;
/** `PATCH`/`DELETE …/notes/<id>`: one note edited or removed. */
const NOTE_ID_TAIL = /^notes\/([^/]+)$/;
/** `POST …/<provider>/<name>`: a local provider's declared operation. */
const DECLARED_TAIL = /^([^/]+)\/([^/]+)$/;
/** `GET /api/pr/<change>/user/:login`: the hovercard read as the PR's identity. */
const USER_TAIL = /^user\/([^/]+)$/;
/** A conversation, by id. */
const AI_TAIL = /^ai\/conversations\/([^/]+)$/;
const AI_TURNS_TAIL = /^ai\/conversations\/([^/]+)\/turns$/;
/** One of its turns. */
const AI_STREAM_TAIL = /^ai\/conversations\/([^/]+)\/turns\/([^/]+)\/stream$/;
const AI_STOP_TAIL = /^ai\/conversations\/([^/]+)\/turns\/([^/]+)\/stop$/;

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

/** The most distinct keys ONE strip-wide `?prs=` request will serve —
 * `GET /api/activity` and `GET /api/prs/identity` share it, since they share
 * the parser and the same "the strip is user-driven, but nothing stops a
 * hand-edited query string" reasoning (see the activity route's own doc). The
 * client caps its restored strip at `MAX_RESTORED_TABS` (50), so a real strip
 * never reaches this. */
export const MAX_PR_KEYS = 64;

/**
 * The `?prs=<locator,locator,…>` convention both strip-wide routes take
 * (`GET /api/activity`, `GET /api/prs/identity`): each entry is a tab's locator, so a response
 * entry is keyed by the locator that was sent, with no parsing on the client.
 *
 * Deduplicated in request order and capped at `MAX_PR_KEYS`: entries past the cap are DROPPED
 * rather than 400'd (a hand-edited or buggy query string should still get an answer for the
 * strip's worth of tabs). Which change each locator names is the dispatcher's. A `,` never
 * appears in a locator, so it separates them.
 */
export const splitPrKeys = (raw: string | null): string[] => {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const rawKey of raw.split(",")) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    if (seen.size >= MAX_PR_KEYS) break;
    seen.add(key);
  }
  return [...seen];
};

/**
 * `?refs=`: PR references as text names them (`owner/repo#n`, comma-separated), each a PR on the
 * served host. Text from a PR body is the client's to find but the server's to read: the answer
 * is keyed by the reference as sent. One that names no PR is skipped.
 */
export const parseTextRefs = (raw: string | null): AskedPr[] => {
  if (!raw) return [];
  const parsed: AskedPr[] = [];
  const seen = new Set<string>();
  for (const rawRef of raw.split(",")) {
    const value = rawRef.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (seen.size > MAX_PR_KEYS) break;
    const named = refFromLegacyKey(value);
    // The PR as GitHub is asked for it: one canonical spelling, whatever case the text used.
    const ref = named && canonicalPrRef(named);
    if (ref) parsed.push({ locator: value, ref });
  }
  return parsed;
};

/**
 * `PUT /api/ui-state/pr/<locator>` (one encoded segment): durable UI state for one PR, the bucket
 * keyed by its locator. Matched on its own rather than through `parsePrPath`, because every
 * PR-SCOPED route opens a session first (a cold auto-clone: gh + a git fetch, tens of seconds,
 * and impossible offline). Persisting where the user is must be instant and must work with
 * GitHub unreachable, so this route never touches a session; it only writes a JSON bucket. Any
 * valid locator is accepted, whatever its host: the store is shared by every instance.
 */
const UI_STATE_PR_PATH = /^\/api\/ui-state\/pr\/([^/]+)$/;

/**
 * The locator a `PUT /api/ui-state/pr/<locator>` names, decoded; null for any other request, and
 * a `BadRequest` for a segment that does not decode.
 */
const uiStatePrLocator = (method: string | undefined, pathname: string): string | null => {
  const match = method === "PUT" ? UI_STATE_PR_PATH.exec(pathname) : null;
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new BadRequest("invalid PR locator");
  }
};

/** The retired `PUT /api/ui-state/pr/:owner/:repo/:number` an outdated page still sends. */
const RETIRED_UI_STATE_PR_PATH = /^\/api\/ui-state\/pr\/[^/]+\/[^/]+\/[^/]+$/;

export interface PrPathMatch {
  /** The change the route names, as the dispatcher resolved it. */
  id: ChangeId;
  tail: string;
}

/** The refusal of a write, or of a retired route, from a page older than this server's protocol. */
const clientOutdatedRefusal = {
  status: 409,
  code: CLIENT_OUTDATED,
  error: "this page is older than purr: reload it",
} as const;

/** A PR route naming a registered local provider's change, still to be looked up. */
export interface PrPathLookup {
  lookup: () => Promise<PrPathMatch | PrPathRefusal>;
}

/**
 * Whether a request is a write the protocol gate covers: every ui-state write, a presence update,
 * and every PR-scoped write. A page that does not speak `CLIENT_PROTOCOL` would store the shapes
 * it knows (owner/repo keys, bare user ids), so its writes are refused before anything changes.
 */
export const isGatedWrite = (
  method: string | undefined,
  pathname: string,
  scoped: boolean,
): boolean =>
  method !== "GET" &&
  method !== "HEAD" &&
  (scoped || pathname === "/api/presence" || pathname.startsWith("/api/ui-state/"));

/** Whether the request carries this build's client protocol (`CLIENT_PROTOCOL_HEADER`). */
const speaksCurrentProtocol = (req: IncomingMessage): boolean => {
  const header = req.headers[CLIENT_PROTOCOL_HEADER.toLowerCase()];
  return (Array.isArray(header) ? header[0] : header)?.trim() === CLIENT_PROTOCOL;
};

/**
 * A PR route this server will not serve, and why: a locator it does not serve
 * (`ChangeRefusal`), or the retired `/api/pr/:owner/:repo/:number/…` shape an outdated page
 * still sends.
 */
export interface PrPathRefusal {
  refused: ChangeRefusal | typeof clientOutdatedRefusal;
  /** A registered local provider's change it does not serve: its address and the route's tail. */
  unserved?: { readonly address: LocalChangeAddress; readonly tail: string };
}

// The route shape pages before locators used; recognised only to refuse it.
const RETIRED_PR_API_PATH = /^\/api\/pr\/[\w.-]+\/[\w.-]+\/\d+(?:\/.*)?$/;

/**
 * The change a PR-scoped route names, and its tail: `/api/pr/<locator>/…` (one encoded segment)
 * names whatever change the locator does (`ChangeDispatch.resolveLocator`), or is refused, with
 * nothing read from, or sent to, any host it names, decided without awaiting: a registered local
 * provider's change is answered as a `lookup` the caller awaits. The retired owner/repo/number
 * shape is refused as an outdated client. Null for any other path.
 */
export const parsePrPath = (
  pathname: string,
  changes: ChangeDispatch,
): PrPathMatch | PrPathRefusal | PrPathLookup | null => {
  // A locator always holds a `:` (plain or encoded as `%3A`), which the retired shape's
  // segments cannot, so the retired shape is told apart first.
  if (RETIRED_PR_API_PATH.test(pathname)) return { refused: clientOutdatedRefusal };
  const named = parsePrApiPath(pathname);
  if (!named) return null;
  const answer = (resolution: Resolution): PrPathMatch | PrPathRefusal => {
    if ("id" in resolution) return { id: resolution.id, tail: named.tail };
    const { refused, unserved } = resolution;
    return unserved === undefined
      ? { refused }
      : { refused, unserved: { address: unserved, tail: named.tail } };
  };
  const classified = changes.classifyLocator(named.locator);
  return "lookup" in classified
    ? { lookup: async () => answer(await classified.lookup()) }
    : answer(classified);
};

export interface StartServerOptions {
  /** The PR to pre-open at launch; omit to start sessionless. */
  initial?: PrRef | null;
  /** Pending launch target to resolve once signed in. */
  launchTarget?: string | null;
  port?: number;
  open?: boolean;
  /**
   * Shows the reader the link that opens the page with its secret (`pageSecret.ts`), when no
   * browser is opened on it. Only for a terminal: what purr logs, a file may keep. Without it
   * the address alone is logged.
   */
  showLink?: ((link: string) => void) | undefined;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
  /** Override `process.platform` when stamping `data-platform` on desktop HTML (for tests). */
  shellPlatform?: NodeJS.Platform;
  /** Base file URL for resolving `/legal/*` documents (defaults to `import.meta.url`; for tests). */
  legalBase?: string;
  /**
   * Reads the Mermaid render frame's script (`GET /api/mermaid-frame`), null when it isn't built.
   * Defaults to the web build's `mermaid-frame/runtime.js`; for tests.
   */
  mermaidFrameScript?: () => Promise<string | null>;
  /**
   * Notified whenever `PUT /api/ui-state/global` stores a valid `ThemePref`
   * (`"light"`, `"dark"`, or `"system"`). Used by the desktop entry (`src/desktopMain.ts`)
   * to keep the native shell's window appearance in sync.
   */
  onThemeChange?: (theme: ThemePref) => void;
  /**
   * Wires up `GET /api/storage`, `PUT /api/storage/policy`, and
   * `POST /api/storage/gc`, and the post-clone cap-only sweep hook
   * (`sessions.ts#createOpenFn`). `undefined` — the default, and what every
   * test that doesn't ask for one gets — means those three routes 503 with
   * `storage disabled` and NOTHING here ever calls `scanCache`: the route-
   * test fleet must never reach the real `~/.cache/purr`, which it would
   * otherwise (tests set `PURR_STATE_DIR` but not always `PURR_CACHE_DIR`).
   * `src/launch.ts#launchWeb` builds the real one with
   * `storage.ts#createStorageJanitor` and also owns the deferred at-start
   * `sweep()` timer — never scheduled from in here (design §3).
   */
  storage?: StorageJanitor;
  /**
   * Wires up the background history download: `GET/POST
   * /api/storage/clone/:owner/:repo`, and (from the next layer) the shallow
   * fast path itself. `undefined` — the default, and what every test that
   * doesn't ask for one gets — means the clone routes 503
   * `deepen_disabled`, `createOpenFn` keeps using `gh repo clone --bare`, and
   * `fetchPullRequest` keeps taking its full-clone branch on the complete
   * clones the route-test fleet builds. So the fleet is behaviourally
   * unchanged without one. `src/launch.ts#launchWeb` always passes one.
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
  /** The AI features offered, and the settings that say who answers them. Defaults to no AI. */
  ai?: { features: readonly Feature[]; settings: AiSettings };
  /**
   * Whether to use the on-disk session cache for instant startup without
   * network blocking. Defaults to true.
   */
  sessionCache?: boolean;
  /**
   * Move service managing background worker threads and move caching.
   * Defaults to a fresh per-server MoveService instance, cleanly terminated on server close.
   */
  moveService?: MoveService;
  /**
   * Highlight service managing background worker threads and syntax highlighting cache.
   * Defaults to a fresh per-server HighlightService instance, cleanly terminated on server close.
   */
  highlightService?: HighlightService;
  /**
   * Event broker managing Server-Sent Events (SSE) connections for GET /api/events.
   * Cleanly closed on server close.
   */
  eventBroker?: EventBroker;
  /**
   * Cache for CI check run annotations, valid per head while completed checks are unchanged.
   * Defaults to a fresh per-server AnnotationsCache instance, cleanly cleared on server close.
   */
  annotationsCache?: AnnotationsCache;
  /**
   * Which PRs this server owns (review-revision spec §2.5). Defaults to a
   * registry with the 32-lock budget, closed with the server; tests inject
   * smaller budgets and clocks.
   */
  owners?: PrOwners;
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
  /** Custom session opener; defaults to defaultOpen. Used by route tests. */
  openFn?: (
    ref: PrRef,
    ledger: Ledger,
    previous?: GitHubSession,
  ) => GitHubSession | Promise<GitHubSession>;
  /**
   * The local providers, by name: each serves the changes its locators name
   * (`<provider>:local:<name>#<number>`), and only those: the retired owner/repo/number route
   * shape is refused as an outdated client.
   */
  providers?: LocalProviders;
  /** Dependency insight service; defaults to production service with disk caching. */
  dependencyInsight?: InsightService;
  /** Test hook: overrides the outline resolver for GET definition (defaults to createHighlightSides.outline). */
  outlineFor?: (
    commit: string,
    path: string,
    priority?: HighlightPriority,
  ) => Promise<ServerBlobOutline | null>;
  /** Injected GitHub client */
  github: GitHub;
  /** Injected connectivity tracker */
  connectivity: Connectivity;
  /** Injected GitHub account */
  account?: Account;
  /**
   * Identity contexts whose default is `account`; omitted, the server builds them with no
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
   * `test/reachSingleIdentity.test.ts`) watch file access through it, so every store the server
   * builds must take it; one that reads the file through `node:fs` directly would go unseen.
   */
  jsonFs?: JsonFileSystem;
  /**
   * Test hook: where the server looks its host's column up. Defaults to the providers' own
   * columns (`providerCapabilities`); only tests pass another source.
   */
  capabilities?: CapabilitySource;
}

/**
 * `signal` is aborted when the client disconnects before its response is sent —
 * a cancelled fetch, a closed tab, an unmounted component. Handlers that queue
 * work on the user's behalf use it to drop that work; the rest ignore it.
 */
type RouteHandler = (
  url: URL,
  body: unknown,
  signal: AbortSignal,
  req: IncomingMessage,
  res: ServerResponse,
) => unknown;
type PrRouteHandler = (
  entry: SessionEntry,
  ref: PrRef,
  url: URL,
  body: unknown,
  scopes: RequestScopes,
  op: { ops: OperationRegistry; id: string } | undefined,
  req: IncomingMessage,
  gh?: GitHub,
  lease?: Lease,
  opts?: {
    rebuilt?: boolean;
    signal?: AbortSignal;
    /** The identity the request resolved, once, at its entry. */
    served?: IdentityContext;
  },
) => unknown;

/** The change a change route serves, as either provider's path opened it. */
interface RouteChange {
  /** The change, as events and caches name it. */
  readonly id: ChangeRef;
  /** What its rows show as its owner and repository: display only, never a key. */
  readonly display: { readonly owner: string; readonly repo: string };
  readonly session: Session;
  /** The commit views its session serves (GitHub's entry keeps them; a local change computes them). */
  commitViews(mode: WhitespaceMode): Promise<CommitView[]>;
  /**
   * Runs `run`, a write of purr's own state of the change (a note), as the change's writes run:
   * a local change's in its write lane, behind its recovery barrier (`localSessions.write`); a
   * GitHub PR's in its review write lane (`serialized`), which every session of the PR shares.
   */
  write<T>(run: () => T | Promise<T>): Promise<T>;
}

/**
 * A route any change is served through, whichever provider serves it: it reads or writes purr's
 * own work on the change's session and clone, or reads through the change's provider operations
 * as its session names them (the artifact routes, `artifactReadOf`), never a provider of its own
 * choosing.
 */
type ChangeHandle = (
  change: RouteChange,
  url: URL,
  body: unknown,
  scopes: RequestScopes,
  opts: { signal?: AbortSignal },
) => unknown;

/** What a GitHub route served on its request is given, once the PR's identity is resolved. */
interface GitHubRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly ref: PrRef;
  /** The route's match on its tail: the tail, then what its pattern captured. */
  readonly params: readonly string[];
  readonly body: unknown;
  /** The identity the request resolved; refused when it resolved none. */
  readonly served: () => IdentityContext;
  /** A scoped read's binding incarnation, as it stood when the read was admitted. */
  readonly scopedRead: BindingIncarnation | null;
  /** Refuses a raw read whose `?incarnation=` is not its binding's live one. */
  readonly checkRawIncarnation: () => void;
  /** The PR's session, opened, tracked and admitted until the response ends. */
  readonly openSession: () => Promise<SessionEntry>;
  /** The lease a leased route (`ChangeRouteEntry.lease`) was admitted under. */
  readonly admission: { lease: Lease; github: GitHub } | undefined;
  /** Answers the asset at `target` read as `as`. */
  readonly answerAsset: (target: URL, as: Account, cacheControl: string) => Promise<void>;
  /** Stamps the answer with `account`'s revision. */
  readonly stamp: (account: Account) => void;
  /** The snapshot the request was made against (`RouteSnapshot.asked`). */
  readonly snapshot: string | null;
}

/** What a local change's route is given: its request, its change, and how it is read. */
interface LocalRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly id: LocalChangeId;
  /** The route's match on its tail: the tail, then what its pattern captured. */
  readonly params: readonly string[];
  readonly body: unknown;
  /** The whitespace mode a session read or a refresh answers in: the request's, as it came. */
  readonly mode: WhitespaceMode;
  /** The snapshot the request was made against (`RouteSnapshot.asked`). */
  readonly snapshot: string | null;
}

/**
 * The snapshot a request on a snapshot-binding route was made against (`?snapshot=`), as the
 * entry reads it: `asked` on every such route, null when the request named none; `bound` the
 * same where its provider's path checks it around the route (`SNAPSHOT_BOUND_ROUTES`), null
 * where the route binds its own way (a stream, bytes) and checks `asked` itself.
 */
interface RouteSnapshot {
  readonly asked: string | null;
  readonly bound: string | null;
}

/**
 * Refuses a request made against snapshot `asked` once the change is served from another
 * (`current`; none once its session is gone): the one check of a snapshot-bound request, on every
 * provider's path. A request that named none is never refused, and `current` never read.
 */
const requireSnapshot = (asked: string | null, current: () => string | undefined): void => {
  if (asked === null) return;
  const served = current();
  if (served !== asked) throw new SnapshotChangedError(served ?? "");
};

/** A local write's response, and the receipt its operation id records. */
type LocalWritten = {
  answer: unknown;
  receipt: WriteReceipt;
  /** What runs once the answer is out, bearing on nothing it says (a replacement's settlement). */
  afterAnswer?: () => void;
};

/**
 * A local operation's outcome as its change's files record it (`localStateReceipt`): committed
 * with the number of the change it published in this one's place among them.
 */
type StoredLocalOutcome =
  | OperationOutcome
  | { status: "committed"; receipt: WriteReceipt; replacedBy: number };

/** How GitHub's path serves a route, once the PR's identity is resolved. */
type GitHubServe =
  /** On the PR's session, opened and admitted for the request. */
  | { readonly session: PrRouteHandler }
  /** The route any change is served through, on the PR's session. */
  | { readonly change: ChangeHandle }
  /** On the request itself: the route opens nothing unless it asks (`GitHubRequest.openSession`). */
  | { readonly direct: (request: GitHubRequest) => Promise<void> };

/** How a local change's path serves a route. Every one but `unadmitted` runs admitted. */
type LocalServe =
  /** The route any change is served through, on the change's session. */
  | { readonly change: ChangeHandle }
  /**
   * On the admitted session: a read, a refresh, or a write of purr's own state of the change
   * through its lane (`laneRouteChange`); `before` runs before it is admitted.
   */
  | {
      readonly read: (request: LocalRequest & { session: LocalSession }) => Promise<unknown>;
      readonly before?: (id: LocalChangeId) => Promise<void>;
    }
  /** A write, under its operation id, in the change's lane. */
  | { readonly write: (session: LocalSession, body: unknown) => Promise<LocalWritten> }
  /** The operation the tail names, when the change's provider declares it. */
  | { readonly declared: true }
  /** Answered from the change's ownership records alone: nothing is acquired or admitted. */
  | { readonly unadmitted: (request: LocalRequest) => Promise<unknown> };

/** What a route's body can ask for that only some providers offer, read from the body alone. */
interface BodyNeed {
  readonly capability: ProviderCapability;
  readonly asked: (body: unknown) => boolean;
}

/**
 * What a change's session or ref says that keeps the client from offering a route no capability
 * gates: its status is polled (`statusPolled`), it has a connection an outbox entry waits on
 * (`connection`), or it needs an account (`needsAccount`).
 */
export type OfferedWhen = "polled" | "connected" | "account";

/**
 * One route on a change: what it needs, how each provider's path serves it, and what kind of
 * request it is. The one table both dispatch and the route census read (`changeRoutesOf`).
 */
interface ChangeRouteEntry {
  /**
   * The capabilities it exists only with: for a change whose provider lacks one, it answers 404
   * `unsupported` before anything is resolved, read, opened or asked of any provider. A change is
   * advertised a capability only where every route needing it is served (`describeChange`).
   */
  readonly needs?: readonly ProviderCapability[];
  /** What its body can ask for beyond `needs` (a review-mode comment, an enqueue). */
  readonly bodyNeeds?: BodyNeed;
  /**
   * Checks the request against the change it names, from the change's id and the route's match
   * alone: a request it refuses is answered before anything is acquired, opened or admitted.
   */
  readonly validate?: (id: ChangeId, params: readonly string[]) => void;
  /**
   * A PR mutation, admitted only as the PR's bound identity: `"github"` posts to GitHub (a
   * re-routed or guessed tab asks once first), `"purr"` changes only purr's own state.
   */
  readonly mutation?: "github" | "purr";
  /** A review write: registered under its operation id (`?op=&epoch=`) and admitted on its ledger. */
  readonly write?: true;
  /**
   * A scoped read: served on a GitHub PR by its binding as it stands (`incarnationOf`), never by
   * resolving one; one with none is refused (`BindingGoneError`).
   */
  readonly scopedRead?: true;
  /** Admitted under a lease of the PR's identity once its body is read, though no PR write. */
  readonly lease?: true;
  /** Answered whatever identity the request resolves, from ownership records alone. */
  readonly identityFree?: true;
  /** For a route a local change is not served that no capability gates: what hides it. */
  readonly offeredWhen?: OfferedWhen;
  /** A pattern route's match on a tail: the tail, then its captures; null when it does not match. */
  readonly match?: (tail: string) => readonly string[] | null;
  readonly github?: GitHubServe;
  readonly local?: LocalServe;
  /**
   * Served on a registered local provider's change it does not serve now, from the change's
   * records alone (its address, never a handle, session or display): a route without it answers
   * such a change's refusal.
   */
  readonly unserved?: (request: UnservedRequest) => Promise<unknown>;
}

/** A request on a registered local provider's change it does not serve (`ChangeRouteEntry.unserved`). */
interface UnservedRequest {
  readonly url: URL;
  readonly address: LocalChangeAddress;
  readonly params: readonly string[];
}

/** A change route as `routeOf` finds it: its key, its entry, and its match on the tail. */
interface ChangeRouted {
  readonly key: string;
  readonly entry: ChangeRouteEntry;
  readonly params: readonly string[];
}

/** A request body read before its route is admitted, or why it could not be read. */
type EarlyBody = { body: unknown } | { error: unknown };

/** Whether a request of `method` carries a body its route reads. */
const carriesBody = (method: string | undefined): boolean =>
  ["POST", "PATCH", "PUT", "DELETE"].includes(method ?? "");

/**
 * What one change request's admission leaves for the rest of the request: the GitHub PR it
 * named, the identity it resolved, its scoped read's guard and its write's operation and ledger
 * admission, which its error answer and its end read.
 */
interface ChangeRequestState {
  ref: PrRef | null;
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

/** `handle` as the route every change is served through, on either provider's path. */
const changeRoute = (handle: ChangeHandle): { github: GitHubServe; local: LocalServe } => ({
  github: { change: handle },
  local: { change: handle },
});

/** `pattern`'s match on a tail, as a pattern route's `match`. */
const matching =
  (pattern: RegExp) =>
  (tail: string): readonly string[] | null =>
    pattern.exec(tail);

/**
 * Local change `id`, served from `session`, as one request's change route reads it: its commit
 * views are built once for the request, however many paths it checks against them. Its writes
 * run through `write`, the change's lane.
 */
const localRouteChange = (
  id: LocalChangeId,
  session: LocalSession,
  write: RouteChange["write"],
): RouteChange => {
  // oxlint-disable-next-line purr/no-adhoc-state -- index: one request's commit views by whitespace mode, dropped with the request
  const views = new Map<WhitespaceMode, Promise<CommitView[]>>();
  return {
    id,
    display: id.display,
    session,
    write,
    commitViews: (mode) => {
      let built = views.get(mode);
      if (built === undefined) {
        built = review.commitViews(session, mode);
        views.set(mode, built);
      }
      return built;
    },
  };
};

/** GitHub's PR `ref`, served from `entry`, as a change route reads it. */
const githubRouteChange = (entry: SessionEntry, ref: PrRef): RouteChange => ({
  id: githubChangeRef(ref),
  display: { owner: ref.owner, repo: ref.repo },
  session: entry.session,
  commitViews: (mode) => entry.commitViews(mode),
  write: async (run) => await serialized(entry.session, async () => await run()),
});

/** The first of `needs` that `column` does not offer, if any. */
const missingCapability = (
  column: ProviderCapabilities,
  needs: readonly ProviderCapability[],
): ProviderCapability | undefined => needs.find((name) => !column[name]);

/** A review-mode comment joins a pending review. Read, not validated: the route validates it. */
const COMMENT_BODY_NEEDS: BodyNeed = {
  capability: "batchedReview",
  asked: (body) => isRecord(body) && commentModeOf(body) === "review",
};

/** An enqueue joins a merge queue. */
const MERGE_BODY_NEEDS: BodyNeed = {
  capability: "mergeQueue",
  asked: (body) => isRecord(body) && body.action === "enqueue",
};

/**
 * PR-scoped routes bound to a specific session snapshot (matrix §2).
 * Only bound when the request carries `snapshot=<id>`.
 */
interface OpenBody {
  ref: string;
}

/**
 * `PUT /api/presence`'s body: a window id, its update counter, its PR keys, and, once the window
 * has a choice, each tab's identity (`acting`: keys among `prs`, header-safe user ids).
 */
export const asPresenceBody = (body: unknown): PresenceBody => {
  if (!isRecord(body)) throw new BadRequest("expected { window, seq, prs }");
  const { window, seq, prs, acting } = body;
  if (typeof window !== "string" || window === "" || window.length > 100) {
    throw new BadRequest("window must be a non-empty string of at most 100 characters");
  }
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
    throw new BadRequest("seq must be a non-negative integer");
  }
  if (
    !Array.isArray(prs) ||
    prs.length > 200 ||
    !prs.every((pr): pr is string => typeof pr === "string" && pr.length <= 300)
  ) {
    throw new BadRequest("prs must be at most 200 strings");
  }
  if (acting === undefined) return { window, seq, prs };
  if (!isRecord(acting) || Array.isArray(acting)) {
    throw new BadRequest("acting must be an object of PR locators to identity keys");
  }
  const entries = Object.entries(acting);
  const shown = new Set(prs);
  const valid = entries.filter(
    (entry): entry is [string, string] => shown.has(entry[0]) && isHeaderSafeId(entry[1]),
  );
  if (entries.length > 200 || valid.length !== entries.length) {
    throw new BadRequest("acting must map at most 200 locators of prs to identity keys");
  }
  return { window, seq, prs, acting: Object.fromEntries(valid) };
};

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

const asOpenBody = (body: unknown): OpenBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { ref: requireString(body.ref, "ref") };
};

/** `POST /api/prs/resolve`'s body: `{ text }`, at most 4096 characters. */
const asResolveBody = (body: unknown): PrResolveBody => {
  if (!isRecord(body) || typeof body.text !== "string") throw new BadRequest("expected { text }");
  if (body.text.length > 4096) throw new BadRequest("text must be at most 4096 characters");
  return { text: body.text };
};

const effectivePort = (u: URL): string => u.port || (u.protocol === "https:" ? "443" : "80");

const isRequestOrigin = (target: URL, hostHeader: string | undefined): boolean => {
  if (!hostHeader) return true;
  let serverUrl: URL;
  try {
    serverUrl = new URL(`http://${hostHeader}`);
  } catch {
    return true;
  }
  const sameHost =
    target.hostname.toLowerCase() === serverUrl.hostname.toLowerCase() ||
    (isLoopbackHostname(target.hostname) && isLoopbackHostname(serverUrl.hostname));
  return sameHost && effectivePort(target) === effectivePort(serverUrl);
};

const classifyAssetUrl = (
  text: string,
  hostHeader: string | undefined,
  mint?: (target: URL) => string | null,
): AssetUrlDisposition => {
  let target: URL;
  try {
    target = new URL(text);
  } catch {
    return { kind: "blocked" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { kind: "blocked" };
  }
  // A user name or password in an image URL is a credential sent to whoever serves it.
  if (target.username !== "" || target.password !== "" || isRequestOrigin(target, hostHeader)) {
    return { kind: "blocked" };
  }
  const minted = mint?.(target) ?? null;
  if (minted !== null) return { kind: "minted", url: minted };
  return { kind: "held", host: target.hostname };
};

/** `POST /api/asset-urls`: content images judged for no change, with no account. */
const GLOBAL_ASSET_URLS_PATH = /^\/api\/asset-urls$/;

/**
 * An image URL judged with no account (a local change, or a surface that reads for no change):
 * `direct` for GitHub's public user content, which any change loads as written with no token
 * (`assetEntry` sends it none). An asset read with an account's token (an attachment, judged for
 * its own host as a change on that host would) is `blocked`: there is no identity to read it as,
 * and none is chosen. Any other image is `held` for the reader's own Load.
 */
const accountFreeAssetUrl = (text: string, hostHeader: string | undefined): AssetUrlDisposition => {
  const judged = classifyAssetUrl(text, hostHeader);
  if (judged.kind !== "held") return judged;
  const target = new URL(text);
  const entry = assetEntry(target, target.hostname);
  if (entry === null) return judged;
  return entry.sendToken ? { kind: "blocked" } : { kind: "direct" };
};

/** `POST /api/asset-urls`' body: at most `MAX_ASSET_URLS` URLs. */
const asGlobalAssetUrlsBody = (body: unknown): GlobalAssetUrlsBody => {
  if (
    !isRecord(body) ||
    !Array.isArray(body.urls) ||
    !body.urls.every((url): url is string => typeof url === "string")
  ) {
    throw new BadRequest("expected { urls: string[] }", "invalid-body");
  }
  if (body.urls.length > MAX_ASSET_URLS) {
    throw new BadRequest(`at most ${MAX_ASSET_URLS} urls`, "invalid-body");
  }
  return { urls: body.urls };
};

/** `POST …/asset-urls`' body: the binding incarnation and at most `MAX_ASSET_URLS` URLs. */
const asAssetUrlsBody = (body: unknown): AssetUrlsBody => {
  if (
    !isRecord(body) ||
    typeof body.incarnation !== "string" ||
    !Array.isArray(body.urls) ||
    !body.urls.every((url): url is string => typeof url === "string")
  ) {
    throw new BadRequest("expected { incarnation: string, urls: string[] }", "invalid-body");
  }
  if (body.urls.length > MAX_ASSET_URLS) {
    throw new BadRequest(`at most ${MAX_ASSET_URLS} urls`, "invalid-body");
  }
  // Anything but exactly "published" is unpublished: never sent to GitHub to render.
  const source: ContentSource = body.source === "published" ? "published" : "unpublished";
  return { incarnation: body.incarnation, urls: body.urls, source };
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
 * identity only by its key, and the server keeps it by user id.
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

/** `idleDays`/`maxBytes` of `0` are the deliberate "never"/"unlimited" sentinels — never negative. */
const requireNonNegativeInteger = (value: unknown, field: string): number => {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 0) {
    throw new BadRequest(`${field} must be a non-negative integer`);
  }
  return number;
};

/**
 * `history` is OPTIONAL on the wire and validated against the four literals:
 * a client that only means to change a threshold (or one written before this
 * field existed) leaves the current value alone rather than resetting it to a
 * default it never asked for.
 */
const asStoragePolicyBody = (body: unknown, current: StoragePolicy): StoragePolicy => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.history !== undefined && !isHistoryPolicy(body.history)) {
    throw new BadRequest(`history must be one of ${HISTORY_POLICIES.join(", ")}`);
  }
  return {
    idleDays: requireNonNegativeInteger(body.idleDays, "idleDays"),
    maxBytes: requireNonNegativeInteger(body.maxBytes, "maxBytes"),
    history: body.history === undefined ? current.history : body.history,
  };
};

interface GcBody {
  dryRun: boolean;
  idleDays?: number;
  maxBytes?: number;
  all?: boolean;
  repos?: string[];
}

/**
 * `dryRun` is REQUIRED, not defaulted: a missing body (an empty POST) used
 * to fall back to `dryRun ?? false` — a bare `POST /api/storage/gc` with no
 * body silently ran a REAL apply. Forcing every caller to say which one
 * they meant makes that impossible; `SettingsStorage.tsx` and `purr gc`'s
 * HTTP-shaped calls (there are none today, but any future one) must send
 * `{ dryRun: true }` or `{ dryRun: false }` explicitly.
 */
const asGcBody = (body: unknown): GcBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const result: GcBody = { dryRun: requireBoolean(body.dryRun, "dryRun") };
  if (body.idleDays !== undefined) {
    result.idleDays = requireNonNegativeInteger(body.idleDays, "idleDays");
  }
  if (body.maxBytes !== undefined) {
    result.maxBytes = requireNonNegativeInteger(body.maxBytes, "maxBytes");
  }
  if (body.all !== undefined) result.all = requireBoolean(body.all, "all");
  if (body.repos !== undefined) result.repos = requireStringArray(body.repos, "repos");
  return result;
};

const asUsageBody = (body: unknown): { optOut: boolean } => {
  if (!isRecord(body) || Array.isArray(body)) throw new BadRequest("expected an object body");
  return { optOut: requireBoolean(body.optOut, "optOut") };
};

const asUsageNoticeBody = (body: unknown): { optOut?: boolean } => {
  if (body === undefined || body === null || body === "") return {};
  if (!isRecord(body) || Array.isArray(body)) throw new BadRequest("expected an object body");
  if (body.optOut !== undefined) {
    return { optOut: requireBoolean(body.optOut, "optOut") };
  }
  return {};
};

/** The three storage routes 503 with this when no janitor was wired in (see `StartServerOptions.storage`). */
class StorageDisabledError extends Error {
  constructor() {
    super("storage lifecycle management is disabled for this server");
  }
}

/** The two clone routes 503 with this when no `Deepener` was wired in. */
class DeepenDisabledError extends Error {
  constructor() {
    super("background history download is disabled for this server");
  }
}

/**
 * `GET /api/storage/clone/:owner/:repo` and `POST …/deepen`. Deliberately
 * NOT PR-scoped: this is what the UI polls once a second while a download
 * runs, and a poll must never be able to open a session or start a clone.
 */
const CLONE_PATH = /^\/api\/storage\/clone\/([\w.-]+)\/([\w.-]+)(\/deepen|\/cancel)?$/;

/** The action a clone path's tail names, or null for the plain read. */
const cloneAction = (tail: string | undefined): "deepen" | "cancel" | null => {
  if (tail === "/deepen") return "deepen";
  if (tail === "/cancel") return "cancel";
  return null;
};

/** All of a "Blame before this change" lookup's git calls together. */
const LINE_BEFORE_MS = 10_000;

/** `/api/repos/:owner/:repo/<tail>` — repository-level inspection routes. */
const REPOS_PATH = /^\/api\/repos\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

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
 * The GitHub half of `/api/prs/recent`: the cwd repo's resolved name plus its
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
/** The key a server's last-announced completed-run fingerprint is stored under, per PR and commit. */
const fingerprintKey = (ref: PrRef, commit: string): string => `${legacyKey(ref)}@${commit}`;

/** Every since: oid a PR request carries (query params and a JSON body's scope). */
/**
 * Every place a request can name a scope (design 2026-09-29 §3). A route
 * declares which of these it takes (`ROUTE_SCOPES`); the request step
 * resolves exactly those, so a revision or commit parameter of another
 * route (a line map's `from`/`to`) is never read as a scope. A reviewed
 * toggle's `commit` is the scope the check is written in.
 */
export type ScopeParam =
  | "query.commit"
  | "query.scope"
  | "query.since"
  | "query.from+to"
  | "body.scope"
  | "body.commit";

export const ALL_SCOPE_PARAMS: readonly ScopeParam[] = [
  "query.commit",
  "query.scope",
  "query.since",
  "query.from+to",
  "body.scope",
  "body.commit",
];

/** Each PR route's scope parameters; a route not listed takes none. */
const ROUTE_SCOPES: Readonly<Record<string, readonly ScopeParam[]>> = {
  "GET diff": ["query.commit"],
  "GET patch": ["query.commit"],
  "GET shape": ["query.commit"],
  "GET symbols": ["query.commit"],
  "POST diff/bulk": ["body.commit"],
  "GET moves": ["query.commit"],
  "GET moves/compare": ["query.commit"],
  "GET moves/since-review": [],
  "GET range": ["query.since", "query.from+to"],
  "GET annotations": ["query.scope"],
  "GET dependencies": ["query.scope"],
  "GET artifacts": ["query.scope"],
  "GET artifacts/:key/content": ["query.scope"],
  "GET line-history": ["query.scope"],
  "GET marks": ["query.scope"],
  "GET search": ["query.scope"],
  "GET definition": ["query.scope"],
  "GET rabbit-hole": ["query.scope"],
  "POST marks": ["body.scope"],
  "POST marks/batch": ["body.scope"],
  "POST reviewed": ["body.commit"],
  "POST reviewed/bulk": ["body.commit"],
  "POST ai/conversations": ["body.scope"],
};

export const routeScopeParams = (route: string): readonly ScopeParam[] => ROUTE_SCOPES[route] ?? [];

/** The scope string `param` names in this request, or null when absent. */
const rawScopeOf = (param: ScopeParam, url: URL, body: unknown): string | null => {
  const params = url.searchParams;
  switch (param) {
    case "query.commit":
      return params.get("commit") || null;
    case "query.scope":
      return params.get("scope") || null;
    case "query.since":
      return params.has("since") ? `since:${params.get("since") ?? ""}` : null;
    case "query.from+to": {
      const from = params.get("from");
      const to = params.get("to");
      return from && to ? `${from}..${to}` : null;
    }
    case "body.scope":
      return isRecord(body) && typeof body.scope === "string" && body.scope ? body.scope : null;
    case "body.commit":
      return isRecord(body) && typeof body.commit === "string" && body.commit ? body.commit : null;
  }
  return null;
};

/** The non-head scopes a request's declared parameters name, where they parse. */
export const scopesOfRequest = (
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
): Scope[] => {
  const scopes: Scope[] = [];
  for (const param of params) {
    const value = rawScopeOf(param, url, body);
    if (!value) continue;
    const parsed = parseScope(value);
    if (parsed && parsed.kind !== "head") {
      scopes.push(parsed);
      continue;
    }
    const since = parseSinceScope(value);
    if (since !== null) scopes.push({ kind: "since", oid: since });
  }
  return scopes;
};

/** What the request step hands a route: its declared scopes, resolved. */
export interface RequestScopes {
  declared: readonly ScopeParam[];
  resolved: Partial<Record<ScopeParam, ResolvedScope>>;
  raw: Partial<Record<ScopeParam, string>>;
}

/**
 * Resolves the declared parameters present in this request. A parameter that
 * doesn't name a scope of this PR is a 400 here, with the resolver's message.
 */
export const requestScopes = async (
  session: Session,
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
): Promise<RequestScopes> => {
  const scopes: RequestScopes = { declared: params, resolved: {}, raw: {} };
  for (const param of params) {
    const value = rawScopeOf(param, url, body);
    if (!value) continue;
    scopes.raw[param] = value;
    scopes.resolved[param] = await resolvedScope(session, value);
  }
  return scopes;
};

/**
 * A route's scope: the resolved `param`, or the head scope when the request
 * didn't name one. Asking for a parameter the route didn't declare is a
 * server bug.
 */
export const scopeFor = (
  session: Session,
  scopes: RequestScopes,
  param: ScopeParam,
): ResolvedScope => {
  if (!scopes.declared.includes(param)) {
    throw new Error(`scope parameter ${param} was not declared for this route`);
  }
  return scopes.resolved[param] ?? resolvedHeadScope(session);
};

/**
 * A hard ceiling on how many pages one `since:` miss will page back through
 * (design 2026-09-24 §7) — 2,000 reviews deep is far past anything a real PR
 * has, so this only guards against an unbounded loop if GitHub ever answered
 * `hasPreviousPage: true` forever.
 */
const MAX_OLDER_REVIEW_PAGES = 20;

/**
 * One in-flight older-reviews PAGE FETCH per session (design 2026-09-24 §7):
 * concurrent requests that each miss (the same or a different) `since:` oid
 * while a page is already in flight share that ONE fetch rather than each
 * racing GitHub with their own. The entry is removed the instant its fetch
 * settles, so the NEXT page (needed by a caller whose oid is still missing)
 * starts a fresh run rather than reusing a finished one.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight older reviews paging
let olderReviewsInFlight = new WeakMap<Session, Promise<boolean>>();

/**
 * Every page fetched so far, this session — shared across every request,
 * concurrent or sequential, so the `MAX_OLDER_REVIEW_PAGES` cap is a TOTAL
 * budget per session rather than one per caller. Once it is spent, further
 * pages are refused with no network at all.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: older review page count index
let olderReviewPagesFetched = new WeakMap<Session, number>();

type DependenciesResult = {
  items: DependencyChangeItem[];
  notes: { path: string | null; message: string }[];
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: dependencies caches by scope
const dependenciesCachesByScope = new WeakMap<
  DisposerScope,
  PartitionedCache<Session, string, DependenciesResult>
>();

const dependenciesCacheOf = (
  scope: DisposerScope,
): PartitionedCache<Session, string, DependenciesResult> => {
  let cache = dependenciesCachesByScope.get(scope);
  if (!cache) {
    cache = createPartitionedCache<Session, string, DependenciesResult>(
      {
        name: "dependencies-changes",
        invalidation: {
          on: "never",
          why: "manifest diff between immutable git revisions in session",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 32,
      },
      { scope },
      (k) => k,
    );
    dependenciesCachesByScope.set(scope, cache);
  }
  return cache;
};

/**
 * Fetches ONE page of older submitted reviews (`github.olderReviewCommits`)
 * starting at `before`, merges its commits into `session.reviewCommits` and
 * advances `session.reviewCommitsBefore`. `before` is the caller's already-
 * validated cursor — `ensureSinceForRequest` is the only caller, and it only
 * calls this once it has confirmed `session.reviewCommitsBefore` IS a string,
 * so there is exactly one place that decides whether paging even starts.
 *
 * Returns whether a page actually landed: `false` for a GitHub failure (swallowed
 * silently — `ensureSinceForRequest`'s caller still 400s, same as an oid that
 * was simply never a review's commit) or for the per-session cap already being
 * spent. `ensureSinceForRequest` uses this to know when to stop asking for
 * another page, rather than tracking the cap itself.
 *
 * Single-flighted PER PAGE, not per oid or per caller: this only ever pages
 * ONE page per call, so two callers wanting the SAME next page share its
 * fetch, and a caller whose own oid needs a LATER page simply calls again
 * once the shared one lands — see `ensureSinceForRequest`'s loop.
 */
const pageOlderReviews = (session: Session, before: string, gh?: GitHub): Promise<boolean> => {
  const existing = olderReviewsInFlight.get(session);
  if (existing) return existing;
  const fetched = olderReviewPagesFetched.get(session) ?? 0;
  if (fetched >= MAX_OLDER_REVIEW_PAGES) return Promise.resolve(false);
  // A GitHub change pages through the client it is served with; a local change through its own
  // provider's operations, which hold no account.
  const github = review.isGitHubSession(session) ? session : null;
  // Paging asks for no capability: any column reads it the same.
  const operations = review.isGitHubSession(session)
    ? gh && changeOperationsOf(session, gh, session.deps?.capabilities ?? NO_CAPABILITIES)
    : session.source.operations;
  if (!operations) return Promise.resolve(false);
  const run = (async (): Promise<boolean> => {
    const genAtStart = github?.account.generation();
    let older: { commits: string[]; before: string | null };
    try {
      older = await operations.olderReviewCommits(before);
    } catch {
      return false;
    }
    if (github && github.account.generation() !== genAtStart) {
      return false;
    }
    if (session.reviewCommitsBefore !== before) return false;
    olderReviewPagesFetched.set(session, fetched + 1);
    const known = new Set(session.reviewCommits ?? []);
    const merged = [...(session.reviewCommits ?? [])];
    for (const commit of older.commits) {
      if (!known.has(commit)) {
        known.add(commit);
        merged.push(commit);
      }
    }
    if (
      isDeepStrictEqual(merged, session.reviewCommits) &&
      older.before === session.reviewCommitsBefore
    ) {
      return true;
    }
    await publishOn(session, () => {
      if (session.reviewCommitsBefore !== before) return;
      session.reviewCommits = merged;
      session.reviewCommitsBefore = older.before;
    });
    return true;
  })();
  olderReviewsInFlight.set(session, run);
  void run.finally(() => {
    if (olderReviewsInFlight.get(session) === run) olderReviewsInFlight.delete(session);
  });
  return run;
};

/**
 * Resolves every since baseline a request names BEFORE its handler runs, so
 * the scope code downstream (`requireSince` with a lookup) only ever reads
 * the cache. An oid that isn't a valid candidate is skipped here and
 * 400s in the handler, with the handler's own message.
 *
 * A miss pages older reviews (design 2026-09-24 §7) one page at a time,
 * re-checking `resolveSince` after each, only while there is a concrete
 * cursor to page from (`reviewCommitsBefore` is a STRING) and the network is
 * reachable. `null` means paging already reached the start, so a further miss
 * costs no network; `undefined` means no page has ever been fetched for this
 * session (never resolved online yet) — "unknown, may page" once the next
 * successful session build/refresh learns a real cursor, but nothing to page
 * with right now, so this request just 400s as before.
 *
 * Looping (rather than a single page) matters when two DIFFERENT oids miss
 * concurrently: a shared page fetch might resolve one caller's oid but not
 * the other's, and that other caller must keep paging on its own rather than
 * giving up once the page it happened to share came back — `pageOlderReviews`
 * single-flights per PAGE, not per request, so this loop is what lets it
 * reach a later page. `pageOlderReviews` returning `false` (a failure, or the
 * per-session cap spent) is what stops it — never an unbounded loop, since
 * that cap is shared and finite.
 */
export const ensureScopesForRequest = async (
  session: Session,
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
  deps?: ScopeDeps,
  gh?: GitHub,
): Promise<void> => {
  const effectiveScopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      ...(session.account === undefined ? {} : { account: session.account }),
      scope: review.sessionScopeOf(session),
      connectivity: session.deps?.connectivity,
    });
  // A GitHub change pages older reviews online, through its client; a local change through its
  // own provider, which needs neither.
  const canPage = (): boolean =>
    !review.isGitHubSession(session) ||
    (effectiveScopeDeps.isOnline() && (gh ?? session.deps?.github) !== undefined);
  const scopes: Scope[] = [];
  for (const scope of scopesOfRequest(url, body, params)) {
    if (scope.kind === "since") {
      const known = () =>
        resolveSince(
          session.pr.commits,
          session.head,
          scope.oid,
          session.base,
          session.reviewCommits ?? [],
        );
      while (!known()) {
        const before = session.reviewCommitsBefore;
        if (typeof before !== "string" || !canPage()) break;
        if (!(await pageOlderReviews(session, before, gh ?? session.deps?.github))) break;
      }
      if (!known()) continue;
    } else {
      try {
        validateScope(session, scope, effectiveScopeDeps);
      } catch {
        continue;
      }
    }
    scopes.push(scope);
  }
  await ensureScopes(session, scopes, effectiveScopeDeps);
};

/** Splits `owner/name` on its first `/`. Local git only; never a validation gate. */
const splitOwnerRepo = (repo: string): { owner: string; name: string } => {
  const slash = repo.indexOf("/");
  return slash === -1
    ? { owner: repo, name: "" }
    : { owner: repo.slice(0, slash), name: repo.slice(slash + 1) };
};

/** The event that tells clients a since scope's baseline moved (design 2026-09-24 §5). */
const scopeChangedEvent = (
  session: GitHubSession,
  resolved: ResolvedScope,
): PurrEventPayloadMap["scope-baseline-changed"] => {
  const { owner, name } = splitOwnerRepo(session.repo);
  return {
    owner,
    repo: name,
    number: session.pr.number,
    scope: formatScope(resolved.scope),
    from: resolved.left,
    resolution: resolutionOf(resolved),
  };
};

/**
 * Reconciles run one at a time per session (design 2026-09-29 §2): every
 * request and the history-completion callback await it, so a completed
 * history is re-resolved once and each move is published once. They are
 * chained, not shared, so a reconcile that started before history completed
 * can't stand in for one that needs to re-resolve.
 */
let reconcileEpoch = 0;
// oxlint-disable-next-line purr/no-adhoc-state -- controller: per-account reconcile epochs
const reconcileAccountEpochs = new WeakMap<Account, number>();
// oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight session reconciliations
let reconciles = new WeakMap<GitHubSession, Promise<boolean>>();
let historyCompletedSessions = new WeakSet<GitHubSession>();

const accountReconcileEpoch = (acct: Account | undefined): number =>
  acct ? (reconcileAccountEpochs.get(acct) ?? 0) : 0;

/** Deletes the keys `owns` selects from a per-PR controller map or set. */
const deleteKeys = (
  keyed: Map<string, unknown> | Set<string>,
  owns: (key: string) => boolean,
): void => {
  for (const key of keyed.keys()) if (owns(key)) keyed.delete(key);
};

/** A new per-session store holding `from`'s entries for the `kept` sessions alone. */
const keptFor = <K extends object, V>(from: WeakMap<K, V>, kept: K[]): WeakMap<K, V> => {
  const next = new WeakMap<K, V>();
  for (const session of kept) {
    if (from.has(session)) next.set(session, from.get(session)!);
  }
  return next;
};

/**
 * Every reconcile in flight is abandoned; the next request reconciles again.
 * When `scope` is passed, only that identity's sessions and account epoch are reset so
 * another identity's in-flight reconciles and history-completed flags stay intact.
 */
export const resetReconciles = (scope?: { account: Account; sessions: GitHubSession[] }): void => {
  if (scope) {
    reconcileAccountEpochs.set(scope.account, accountReconcileEpoch(scope.account) + 1);
    for (const session of scope.sessions) {
      reconciles.delete(session);
      historyCompletedSessions.delete(session);
    }
    return;
  }
  reconcileEpoch += 1;
  reconciles = new WeakMap();
  historyCompletedSessions = new WeakSet();
};

/** Resolves true when a scope's baseline moved, so the caller drops the
 * session's served views (the commit rows carry merge-commit baselines). */
export const reconcileScopes = (
  session: GitHubSession,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  deps?: ScopeDeps,
): Promise<boolean> => {
  const effectiveScopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      account: session.account,
      scope: review.sessionScopeOf(session),
      connectivity: session.deps?.connectivity,
    });
  const epoch = reconcileEpoch;
  const acctEpoch = accountReconcileEpoch(effectiveScopeDeps.account);
  const previous = reconciles.get(session) ?? Promise.resolve(false);
  const next = previous
    .catch(() => false)
    .then(() =>
      reconcileOnce(session, historyComplete, publish, effectiveScopeDeps, epoch, acctEpoch),
    );
  reconciles.set(session, next);
  const clear = (): void => {
    if (reconciles.get(session) === next) reconciles.delete(session);
  };
  next.then(clear, clear);
  return next;
};

const reconcileOnce = async (
  session: GitHubSession,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  deps: ScopeDeps,
  epoch: number,
  acctEpoch: number,
): Promise<boolean> => {
  const gen = deps.account?.generation();
  const stillCurrent = () =>
    epoch === reconcileEpoch &&
    acctEpoch === accountReconcileEpoch(deps.account) &&
    (gen === undefined || deps.account?.generation() === gen);

  if (!stillCurrent()) return false;

  if (
    session.dir &&
    !historyCompletedSessions.has(session) &&
    (await historyComplete(session.dir))
  ) {
    if (stillCurrent()) {
      historyCompletedSessions.add(session);
      await publishOn(
        session,
        () => {
          advanceHistoryGeneration(session);
        },
        { stillCurrent },
      );
    }
  }

  if (!stillCurrent()) return false;

  let moved: ResolvedScope[] = [];
  if (hasProvisionalScopes(session) && (await historyComplete(session.dir))) {
    try {
      moved = await reresolveScopes(session, (r) => r.reason === "shallow", deps);
    } catch (error) {
      if (error instanceof git.RepoMissingError) throw error;
      console.error(
        `purr: re-resolving after history completed failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      moved = await settleProvisionalAs(session, "git", deps);
    }
    if (moved.length > 0) await review.invalidateCommitShapes(session, { stillCurrent });
    if (stillCurrent()) {
      for (const resolved of moved) publish(scopeChangedEvent(session, resolved));
    }
  }

  if (!stillCurrent()) return false;

  for (const scope of dueScopes(session, deps)) {
    if (!stillCurrent()) break;
    const before = await resolvedScope(session, scope);
    const after = await ensureScope(session, scope, deps);
    if (resolutionOf(after) !== resolutionOf(before)) {
      moved.push(after);
      if (stillCurrent()) publish(scopeChangedEvent(session, after));
    }
  }

  if (!stillCurrent()) return false;

  const last = session.lastReview;
  if (!last) return moved.length > 0;
  const since: Scope = { kind: "since", oid: last.reviewedOid };
  const cached = isSettledScope(session, since, deps);
  const refreshed = moved.some((r) => formatScope(r.scope) === formatScope(since));
  if (cached && !refreshed) return moved.length > 0;
  const rebuilt = await review.lastReviewPayloadFor(
    session,
    review.viewerReviewOf(last),
    last.baseChanged,
    deps,
  );
  if (!isDeepStrictEqual(rebuilt, session.lastReview) && stillCurrent()) {
    await publishOn(
      session,
      () => {
        session.lastReview = rebuilt;
      },
      { stillCurrent },
    );
  }
  const changed =
    rebuilt.baseline !== last.baseline || rebuilt.baselineReason !== last.baselineReason;
  if (changed && !refreshed && stillCurrent()) {
    const resolved = await resolvedScope(session, since, deps);
    if (stillCurrent()) {
      publish(scopeChangedEvent(session, resolved));
    }
  }
  return moved.length > 0;
};

export const resolveShallowScopes = async (
  sessions: readonly GitHubSession[],
  dir: string,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  onMoved: (session: GitHubSession) => void = () => {},
  depsOf?: (session: GitHubSession) => ScopeDeps,
): Promise<void> => {
  for (const session of sessions) {
    if (session.dir !== dir) continue;
    if (await reconcileScopes(session, () => true, publish, depsOf?.(session))) onMoved(session);
  }
};

/** The revisions a revision-only read names (`rev`, `from`, `to`) — since R/T among them get re-ensured. */
const revParamsOf = (url: URL): string[] =>
  ["rev", "from", "to"].flatMap((name) => {
    const value = url.searchParams.get(name);
    return value ? [value] : [];
  });

/** Module-level registry exposing session managers for test use without mutating Server objects. */
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server session test inspection registry
const serverSessions = new WeakMap<Server, import("./sessions.ts").SessionManager>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server poller test inspection registry
const serverPollers = new WeakMap<Server, import("./poller.ts").Poller>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server identity contexts test inspection registry
const serverIdentities = new WeakMap<Server, IdentityContexts>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server change routes test inspection registry
const serverChangeRoutes = new WeakMap<Server, readonly ChangeRouteCensus[]>();

/** Returns the SessionManager instance for a running server (for test use only). */
export const sessionsOf = (server: Server): import("./sessions.ts").SessionManager | undefined =>
  serverSessions.get(server);

// oxlint-disable-next-line purr/no-adhoc-state -- registry: each server's page secret, gone with the server
const serverPageSecrets = new WeakMap<Server, string>();

/** The secret the page of a running server is opened with (`pageSecret.ts`). */
export const pageSecretOf = (server: Server): string => {
  const secret = serverPageSecrets.get(server);
  if (secret === undefined) throw new Error("not a running purr server");
  return secret;
};

/** A purr server: the HTTP server plus its merge-operation reconciler (tests drive it). */
export type PurrServer = Server & {
  mergeOps: MergeOpReconciler;
  mergeService: MergeService;
  mergesInFlight: Map<string, MergeHold>;
};

/** Returns the Poller instance for a running server (for test use only). */
export const pollerOf = (server: Server): import("./poller.ts").Poller | undefined =>
  serverPollers.get(server);

/** One change route as the route census reads it: what it needs, and which paths serve it. */
export interface ChangeRouteCensus {
  /** `METHOD tail`; a pattern route's tail names its captures. */
  readonly key: string;
  readonly needs: readonly ProviderCapability[];
  /** What its body can ask for beyond `needs`. */
  readonly bodyNeeds: ProviderCapability | undefined;
  readonly github: boolean;
  readonly local: boolean;
  readonly offeredWhen: OfferedWhen | undefined;
}

/**
 * Every route a running server names a change on: the entries of the one table its dispatch
 * reads (for test use only).
 */
export const changeRoutesOf = (server: Server): readonly ChangeRouteCensus[] | undefined =>
  serverChangeRoutes.get(server);

/** Returns the identity contexts a running server serves (for test use only). */
export const identitiesOf = (server: Server): IdentityContexts | undefined =>
  serverIdentities.get(server);

/** A running server's session bindings, as tests drive them. */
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
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server session bindings test inspection registry
const serverSessionIdentities = new WeakMap<Server, SessionIdentitiesHook>();

/** Returns a running server's session bindings (for test use only). */
export const sessionIdentitiesOf = (server: Server): SessionIdentitiesHook | undefined =>
  serverSessionIdentities.get(server);

/** A running server's per-PR controller state, keyed by `legacyKey` (or `legacyKey@commit`), as tests inspect it. */
export interface ServerControllersHook {
  boundedAckTokens: Map<string, string>;
  lastCompletedFingerprints: Map<string, string>;
  reviewRefreshFailing: Set<string>;
  rollupRefreshFailing: Set<string>;
  inFlightReviewRefreshes: Map<string, Promise<void>>;
  /** Keyed by `owner/repo#n`: writes parked behind the PR's pending-review lock. */
  pendingReviewWaiters: ReadonlyMap<string, ReadonlySet<unknown>>;
}
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server controller test inspection registry
const serverControllerHooks = new WeakMap<Server, ServerControllersHook>();

/** Returns a running server's per-PR controller state (for test use only). */
export const serverControllersOf = (server: Server): ServerControllersHook | undefined =>
  serverControllerHooks.get(server);

class OutcomeUnknownError extends Error {
  readonly code = "outcome-unknown" satisfies WriteRefusalCode;
  override readonly cause: unknown;
  constructor(cause?: unknown) {
    // A misplaced comment purr could not take back says where it stands and what to do.
    super(
      cause instanceof CommentMisplacedError
        ? cause.message
        : "Couldn't confirm whether GitHub received this change",
      { cause },
    );
    this.name = "OutcomeUnknownError";
    this.cause = cause;
  }
}

/** A ledger write's receipt: the revision its answer names. */
const ledgerReceipt = ({ committed }: { committed: number }): WriteReceipt => ({ committed });

/** A review write's receipt: the one its answer carries. */
const carriedReceipt = ({ receipt }: { receipt: WriteReceipt }): WriteReceipt => receipt;

/** A review write's answer: the review read after it, and what it committed. */
type ReviewWriteAnswer = ReviewPayload & { receipt: WriteReceipt };

/**
 * Runs write `fn` as operation `op` (`runAsOperation`, its durable write records the id) and
 * settles the id on its outcome. Its answer commits it with the receipt `receiptOf` reads from
 * it; a `CommittedError` commits what it names; a failure
 * once GitHub accepted the mutation commits the change's revision (`CommittedError`); a failure
 * once it may have been sent, or an outbox change whose save failed, is not known
 * (`OutcomeUnknownError`); a local change's write left unresolved on disk stays pending, so a
 * retry under its id is not run again and is never answered as a success; anything else
 * refuses it.
 */
const settleOperation = async <T>(
  op: { ops: OperationRegistry; id: string } | undefined,
  change: { readonly session: { readonly ledger: { readonly revision: number } } },
  receiptOf: (result: T) => WriteReceipt,
  fn: (attempt: MutationAttempt) => Promise<T>,
): Promise<T> => {
  const attempt = createMutationAttempt();
  try {
    const result = await runAsOperation(op?.id, () =>
      runWithMutationAttempt(attempt, () => fn(attempt)),
    );
    op?.ops.commit(op.id, receiptOf(result));
    return result;
  } catch (error) {
    if (error instanceof CommittedError) {
      op?.ops.commit(op.id, { committed: error.committed });
      throw error;
    }
    if (attempt.phase === "accepted") {
      const committed = change.session.ledger.revision;
      op?.ops.commit(op.id, { committed });
      throw new CommittedError(committed, error);
    }
    if (attempt.phase === "maybe-sent" || error instanceof outbox.OutboxPersistError) {
      op?.ops.unknown(op.id);
      throw new OutcomeUnknownError(error);
    }
    if (!unresolvedInLocalState(error)) op?.ops.refuse(op.id);
    throw error;
  }
};

/**
 * Answers a write its operation id already committed with what that id recorded, as its lookup
 * reads it, and nothing else: a repeat send of the id, or a write whose answer is void (its
 * identity was removed while it ran). Never a refusal: the write ran.
 */
const sendCommittedOperation = (
  res: ServerResponse,
  outcome: Extract<OperationStatus, { status: "committed" }>,
): void => sendJson(res, 200, { ...outcome, duplicate: true });

/** Answers a write whose change has another owner now: 409 `stale_epoch`, naming its epoch. */
const sendStaleEpoch = (res: ServerResponse, epoch: number | null): void =>
  sendJson(res, 409, {
    error: responseError("this PR has another owner now; read it again").message,
    code: "stale_epoch" satisfies WriteRefusalCode,
    epoch,
  });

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
 * The browse list's identity filter (`?identities=a,b`, or repeated): identity keys, as the user
 * ids they name, deduped, at most 8. The merged browser drops any that is not an acting candidate.
 */
const browseIdentitiesOf = (url: URL, host: string): string[] | undefined => {
  const ids = userIdsOfKeys(
    url.searchParams.getAll("identities").flatMap((value) => value.split(",")),
    host,
  );
  return ids.length === 0 ? undefined : [...new Set(ids)].slice(0, 8);
};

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
  acct.state().kind === "signed-out" ? null : acct.storedUserId();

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

export const routeScopeOf = (req: { method?: string }, url: URL): RouteScope => {
  const isWrite = req.method !== "GET" && req.method !== "HEAD";
  if (isWrite) {
    if (
      url.pathname.endsWith("/merge") ||
      url.pathname.endsWith("/merge/update-branch") ||
      url.pathname.endsWith("/merge/rebase-stack")
    ) {
      return "write:contents";
    }
    return "write:prs";
  }
  return "read:contents";
};

/**
 * Wraps `res.writeHead` so that the `X-Purr-Account` header is always stamped with the
 * account's revision at the moment headers are committed, rather than only at request entry.
 *
 * Write-time stamping is safe because account revisions are monotonic (they only advance).
 * The web client enforces the two-part invariant that an adopted response's revision must
 * match the request revision and must still match the browser's current revision.
 * Streaming responses (SSE events, NDJSON line history) commit their headers upfront,
 * so they are stamped once at initial writeHead.
 */
const stampAccountRevision = (res: ServerResponse, accountOf: () => Account): void => {
  const origWriteHead = res.writeHead.bind(res);
  // oxlint-disable-next-line typescript/no-explicit-any
  res.writeHead = function (this: ServerResponse, ...args: any[]) {
    if (!ACCOUNT_FREE.has(res)) res.setHeader("X-Purr-Account", accountOf().revision());
    return Reflect.apply(origWriteHead, this, args);
  } as typeof res.writeHead;
};

// oxlint-disable-next-line purr/no-adhoc-state -- registry: the answers about no account, by response
const ACCOUNT_FREE = new WeakSet<ServerResponse>();

/**
 * Marks `res` as an answer that is about no account (local changes only, or this computer's own
 * settings): it goes out without the account revision, which it never reads
 * (`stampAccountRevision`).
 */
const answerWithoutAccount = (res: ServerResponse): void => {
  ACCOUNT_FREE.add(res);
};

/** A route's own inputs naming changes: what it reads, through its own validation. */
interface ChangeInputs {
  /** Whether the inputs are in the body (read before routing, so they are classified too). */
  body?: true;
  /** The texts naming changes, from the route's own parsers; throws as the route would. */
  texts: (url: URL, body: unknown) => string[];
}

/** `url`'s `param`, when present: one text. */
const paramOf = (url: URL, param: string): string[] => {
  const value = url.searchParams.get(param);
  return value ? [value] : [];
};

/**
 * The global routes that name changes, and the inputs each reads. A PR route names its change
 * by its path; every other route names none, and is never answered without the account.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: the change-naming inputs of each route
const CHANGE_INPUTS: Readonly<Record<string, ChangeInputs>> = {
  "GET /api/activity": {
    texts: (url) => [...splitPrKeys(url.searchParams.get("prs")), ...paramOf(url, "active")],
  },
  "GET /api/prs/identity": {
    texts: (url) => [
      ...splitPrKeys(url.searchParams.get("prs")),
      ...splitPrKeys(url.searchParams.get("refs")),
    ],
  },
  "POST /api/pr/open": { body: true, texts: (_url, body) => [asOpenBody(body).ref] },
  "POST /api/prs/resolve": {
    body: true,
    texts: (_url, body) => [prTextSubject(asResolveBody(body).text).subject],
  },
  "PUT /api/presence": {
    body: true,
    texts: (_url, body) => {
      const { prs, acting } = asPresenceBody(body);
      return prs.concat(Object.keys(acting ?? {}));
    },
  },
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

/**
 * A review comment request as its provider writes it and an outbox keeps it: its anchor (a
 * multi-line thread's start side defaulting to its end side), its body and its mode. A single
 * comment carries the commit it is made at (`anchorCommit`, else `head`); a LINE comment its
 * anchor commit when it has one.
 */
const commentInputOf = (
  comment: ReturnType<typeof asReviewCommentBody>,
  mode: "single" | "review",
  anchorCommit: string | null,
  head: string,
): outbox.OutboxCommentInput => {
  const commitId = mode === "single" ? { commitId: anchorCommit ?? head } : {};
  return comment.subjectType === "FILE"
    ? { path: comment.path, subjectType: "FILE", body: comment.body, mode, ...commitId }
    : {
        path: comment.path,
        subjectType: "LINE",
        line: comment.line,
        side: comment.side ?? "RIGHT",
        ...(comment.startLine === undefined
          ? {}
          : {
              startLine: comment.startLine,
              startSide: comment.startSide ?? comment.side ?? "RIGHT",
            }),
        body: comment.body,
        mode,
        ...commitId,
        ...(anchorCommit === null ? {} : { anchorCommit }),
      };
};

/** The mode a review comment request posts in: a review comment unless it asks for a single one. */
const commentModeOf = <M>(comment: { readonly mode?: M }): M | "review" => comment.mode ?? "review";

/**
 * Review comment request `comment` as either provider writes it, read against `session` as it
 * stands: its mode, the earlier commit of the change its line is anchored at (content head no
 * longer has, src/commitAnchor.ts; null at head) and its input (`commentInputOf`).
 */
const preparedComment = async (
  session: Session,
  comment: ReturnType<typeof asReviewCommentBody>,
): Promise<{
  mode: CommentMode;
  anchorCommit: string | null;
  input: outbox.OutboxCommentInput;
}> => {
  const mode = commentModeOf(comment);
  const anchorCommit =
    comment.subjectType === "LINE" && comment.commit !== undefined
      ? await resolveAnchorCommit(session, comment.commit)
      : null;
  return {
    mode,
    anchorCommit,
    input: commentInputOf(comment, mode, anchorCommit, session.pr.head),
  };
};

/**
 * Refuses joining a pending review at an earlier commit with `input` where the shared rule
 * (`commentModes`) does: the one way in takes a single line.
 */
const requireJoinableAtCommit = (input: outbox.OutboxCommentInput): void => {
  const refusal = commentModes({
    atCommit: true,
    range: input.subjectType === "LINE" && input.startLine !== undefined,
    pendingReview: true,
  }).review;
  if (refusal !== null) throw new BadRequest(refusal);
};

/**
 * Posts a single comment through `post`, a provider's refusal while the viewer has a pending
 * review answered in the shared rule's words (the client withholds the button first).
 */
const postSingleComment = async (post: () => Promise<unknown>): Promise<void> => {
  try {
    await post();
  } catch (error) {
    if (error instanceof ReviewAlreadyPendingError) {
      throw new BadRequest(SINGLE_WHILE_PENDING_REFUSAL);
    }
    throw error;
  }
};

/**
 * One review write through the single write path. The prefetch warms what the write reads;
 * applyReviewWrite runs one write of the change at a time and does its own staleness check once
 * it holds its turn, after `first`. The state is the one every session of the change shares, so
 * a write a Refresh overtook is in the session it swapped in.
 */
const prefetchedReviewWrite = async (
  session: Session,
  write: ReviewWrite,
  first?: () => Promise<unknown>,
) => {
  await marks.prepareUntilStable(session, () => prefetchWriteDiffs(session, write));
  return applyReviewWrite(session, write, first);
};

/** A mark-batch request as the review write it asks for. */
const reviewWriteOfBatch = (batch: MarkBatchRequest): ReviewWrite => ({
  scope: batch.scope ?? HEAD_SCOPE,
  expectedBase: batch.expectedBase,
  expectedHead: batch.expectedHead,
  changes: batch.changes ?? [],
  ...(batch.files ? { files: batch.files } : {}),
  ...(batch.names ? { names: batch.names } : {}),
  mode: batch.mode,
});

/** A single-mark request as the batch it is. */
const batchOfMark = (single: MarkSingleRequest): MarkBatchRequest => ({
  expectedBase: single.expectedBase,
  expectedHead: single.expectedHead,
  scope: single.scope,
  changes: [
    { path: single.path, side: single.side, start: single.start, end: single.end, on: single.on },
  ],
  mode: single.mode,
});

const acknowledgeReviewWrite = (entry: SessionEntry, ref: PrRef) => {
  const stamp = { epoch: entry.reviewEpoch, revision: nextReviewRevision(githubChangeRef(ref)) };
  entry.reviewPayloadStale = true;
  entry.reviewStaleGen++;
  return stamp;
};

export type { ViewerRefreshOutcome };

export type ReviewPayloadUpdateOutcome = "adopted" | "offline-fallback" | "superseded" | "failed";

export interface RefreshViewerStateDeps {
  account: Account;
  connectivity: Connectivity;
  github: GitHub;
  baseChangeDeps?: BaseChangeDeps;
  scopeDeps?: ScopeDeps;
  /** The server's "you" set, as every `ReviewDeps` carries it. */
  youLogins: review.ReviewDeps["youLogins"];
  /** What the PR's provider supports, as every `ReviewDeps` carries it. */
  capabilities: ProviderCapabilities;
  serverDisposerScope?: DisposerScope;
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
      scope: deps.serverDisposerScope,
      youLogins: deps.youLogins,
      capabilities: deps.capabilities,
    });
    if (lastReviewResult.kind === "failed") {
      return failureOutcome();
    }
    readCurrent = lastReviewResult.isCurrent;

    const readSeq = nextReviewRevision(githubChangeRef(ref));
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
        console.error(`purr: failed to save session cache for ${legacyKey(ref)}:`, writeRes.error);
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
        scope: deps.serverDisposerScope,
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

export const startServer = async ({
  initial,
  launchTarget,
  port = 0,
  open = true,
  shell,
  shellPlatform,
  legalBase,
  mermaidFrameScript = readMermaidFrameScript,
  onThemeChange,
  storage,
  deepen,
  cloneRemoteUrl,
  sessionCache: sessionCacheOption,
  moveService: explicitMoveService,
  highlightService: explicitHighlightService,
  eventBroker: explicitEventBroker,
  annotationsCache: explicitAnnotationsCache,
  owners: explicitOwners,
  dependencyInsight: explicitDependencyInsight,
  outlineFor: explicitOutlineFor,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  openFn: explicitOpenFn,
  providers = new Map(),
  mergeOpStoreOptions,
  mergeAckTimeoutMs = MERGE_ACK_TIMEOUT_MS,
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
  ai,
  showLink,
}: StartServerOptions): Promise<PurrServer> => {
  const account = explicitAccount ?? unadmittedRootGithub.account;
  /** What the server's host's provider supports: its column, for every PR, read and route. */
  const hostCapabilities = (): ProviderCapabilities => capabilitySource(account.host().host);
  if (explicitIdentities && explicitIdentities.default.account !== account) {
    throw new Error("identity contexts must be built over the server's account");
  }
  const serverDisposerScope = createDisposerScope();
  if (unadmittedRootGithub.scope) {
    serverDisposerScope.add(() => unadmittedRootGithub.scope?.dispose());
  }
  const identities =
    explicitIdentities ??
    createIdentityContexts({
      default: { account, github: unadmittedRootGithub, scope: serverDisposerScope },
    });
  const openIdentityChoices =
    explicitIdentityChoices ??
    (() =>
      fileIdentityChoices(
        join(storageRoot("state", account.host().host), IDENTITY_CHOICES_FILE),
        jsonFs ? { fs: jsonFs } : undefined,
      ));
  let openedIdentityChoices: IdentityChoices | undefined;
  const identityChoices = (): IdentityChoices => (openedIdentityChoices ??= openIdentityChoices());
  const openIdentityReach =
    explicitIdentityReach ??
    (() =>
      fileIdentityReach(
        join(storageRoot("state", account.host().host), IDENTITY_REACH_FILE),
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
  // Built once the server is set up (below); null with `reachRefresh: false`.
  let reachController: ReachController | null = null;
  const router = createRouter({
    contexts: identities,
    choices: identityChoices,
    reach: identityReach,
    onSurprise: (ctx, event) => reachController?.surprise(ctx, event),
    onClearedSso: (owner) => publishPrActingUnder([owner]),
  });
  let migratingPublished: string[] | null = null;
  let defaultMigration: { generation: number; keys: readonly string[] } | null = null;
  // Both hooks run only once a request or an account change reaches the bindings, after the
  // server below has defined what they call.
  const publishPrActing = (ref: { owner: string; repo: string; number: number }): void => {
    migratingPublished?.push(legacyKey(ref));
    eventBroker.publishPrActing(githubChangeRef(ref));
  };
  /**
   * The bound PRs under `owners` (lowercased logins) re-read their acting answer: its
   * `needsAuthorising` for their owner changed.
   */
  const publishPrActingUnder = (owners: Iterable<string>): void => {
    const lowered = new Set([...owners].map((owner) => owner.toLowerCase()));
    if (lowered.size === 0) return;
    for (const ref of bindings.boundRefs()) {
      if (lowered.has(ref.owner.toLowerCase())) publishPrActing(ref);
    }
  };
  const pageSecret = createPageSecret();
  const conversations = createAiConversations({
    features: ai?.features ?? [],
    provider: async () => (await ai?.settings.provider()) ?? null,
  });
  storage?.attachConversations(() => conversations.dirs());
  /**
   * Ends the AI conversations whose change was let go or moved to another account, or whose key
   * was replaced or removed, once what is changing that is done. They would find out by
   * themselves at the model's next word or request.
   */
  const sweepConversations = (): void => queueMicrotask(() => conversations.sweep());
  const aiSettings = (): AiSettings => {
    if (!ai) throw new AiRefusedError("ai-not-set-up");
    return ai.settings;
  };
  const bindings = createSessionBindings(
    identities,
    {
      leave: (ref, from) => {
        leavePr(ref, from);
        sweepConversations();
      },
      changed: (ref) => {
        publishPrActing(ref);
        sweepConversations();
      },
      // A window shows a tab for the PR: it leases it (`PUT /api/presence`).
      shown: (ref) => owners.leased(legacyKey(ref)),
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
  mkdirSync(store.stateDir(), { recursive: true });
  loadWhitespaceMode();
  let mergeService: MergeService;
  /** What Settings → Privacy shows: the heartbeat's payload, with this account's username. */
  const usagePayloadNow = (): UsagePayload =>
    getUsagePayload(process.env, accountIdentities(account));
  const deviceFlow = explicitDeviceFlow ?? createDeviceFlow({ account });
  // Bounded by the viewer verification timeout (`viewerTimeoutMs`, 10 s, in
  // createGitHubContext): requests must not race the initial verification
  // and observe a transient unverified state.
  await account.ready;
  // Owed-Viewed records are written only while this process owns the PR (`owners`, below).
  const ownsPr = (key: string): boolean => owners.holds(key);
  const dispatch = getOrCreateAppDispatch(unadmittedRootGithub, connectivity, {
    account,
    scope: serverDisposerScope,
    owns: ownsPr,
  });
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
    // The default context's dispatch is stopped with the server below; a pinned one also
    // when its context retires.
    if (identityDispatch !== dispatch) {
      serverDisposerScope.add(() => identityDispatch.stop());
      ctx.scope.add(() => identityDispatch.stop());
    }
    return {
      dispatch: identityDispatch,
      scopeDeps: createScopeDeps({ connectivity, account: ctx.account, scope: ctx.scope }),
    };
  });
  /**
   * The context a session belongs to: its account's, else the default (hand-built test
   * sessions carry an account of their own; sessions the server builds always carry a context's).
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
    const userId = ctx.account.storedUserId();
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
   * what it returns runs when the context retires or the server closes. (The default
   * context's attachments are made where they always were.)
   */
  const eachPinnedContext = (attach: (ctx: IdentityContext) => () => void): void => {
    const attachTo = (ctx: IdentityContext): void => {
      if (ctx === identities.default) return;
      const detach = attach(ctx);
      ctx.scope.add(detach);
      serverDisposerScope.add(detach);
    };
    for (const ctx of identities.live()) attachTo(ctx);
    serverDisposerScope.add(identities.onCreated(attachTo));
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
  /**
   * The scope deps a read of `session` resolves with: a GitHub change's identity's, or none for a
   * local change, whose resolver needs no identity (`resolverOf`'s default).
   */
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
  const hostStateDir = (sessionOrHost?: GitHubSession | string): string =>
    outboxStoreFor(sessionOrHost ?? account.host().host);

  const dependencyInsight =
    explicitDependencyInsight ??
    createInsightService({
      outbound: createOutbound({
        fetch: globalThis.fetch,
        now: () => Date.now(),
        scope: serverDisposerScope,
      }),
      cache: createTtlCache({
        now: () => Date.now(),
        dir: join(getCacheDir(), "dependencies"),
        scope: serverDisposerScope,
      }),
      now: () => Date.now(),
    });
  /** The package facts of the local providers that answer their own (`dependencyInsight`). */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each provider's own insight service, made once
  const providerDependencyInsight = new Map<string, InsightService>();
  for (const [provider, registration] of providers) {
    const own = registration.dependencyInsight?.(serverDisposerScope);
    if (own) providerDependencyInsight.set(provider, own);
  }
  /** Where `change`'s package facts come from: its provider's own, else the public sources. */
  const dependencyInsightFor = (change: RouteChange): InsightService =>
    (change.id.kind === "local" ? providerDependencyInsight.get(change.id.provider) : undefined) ??
    dependencyInsight;
  const annotationsCache =
    explicitAnnotationsCache ?? createAnnotationsCache({ account, scope: serverDisposerScope });
  const eventBroker = explicitEventBroker ?? new EventBroker({ host: account.host().host });
  // Publish through THIS server's broker rather than the module-level fan-out, so an
  // event never reaches a different server's clients. Several servers share one process
  // in the test suite, and cross-server bleed there is a debugging tax we have already paid.
  const highlightService =
    explicitHighlightService ?? new HighlightService({ scope: serverDisposerScope });
  const highlightSides = createHighlightSides(highlightService, undefined, {
    scope: serverDisposerScope,
  });
  // Move detection's symbol pre-pass reads outlines through the same
  // highlight service, at background priority, with bounded concurrency.
  const outlinesForMoves = createOutlinesForMoves({
    outline: highlightSides.outline,
  });
  const moveService =
    explicitMoveService ??
    new MoveService({
      publish: (event, change) => eventBroker.publishMoveIndexUpdated(change, event),
      outlinesFor: outlinesForMoves,
      outlineVersion: OUTLINE_VERSION,
      scope: serverDisposerScope,
    });
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: shape results already seeded into highlightSides
  const seededHighlightShapes = new WeakSet<object>();
  const rememberSessionShapes = (session: Session): void => {
    const head = review.peekHeadShape(session);
    if (head && !seededHighlightShapes.has(head)) {
      seededHighlightShapes.add(head);
      highlightSides.rememberSpan(session.dir, session.base, session.head, head.files);
    }
    const commits = review.peekCommitShapes(session);
    if (commits && !seededHighlightShapes.has(commits)) {
      seededHighlightShapes.add(commits);
      for (const shape of commits) {
        highlightSides.rememberSpan(session.dir, shape.left, shape.oid, shape.files);
      }
    }
  };
  const rememberDiffResponses = (
    dir: string,
    diffs: readonly DiffResponse[],
    session?: Session,
  ): void => {
    if (session) rememberSessionShapes(session);
    highlightSides.rememberDiffs(dir, diffs);
  };
  const knownHighlightRevs = (session: Session | undefined): HighlightKnownRevs | undefined => {
    if (!session) return undefined;
    let scopeRevs: Set<string> | undefined;
    let resolvedScopes: ResolvedScope[] | undefined;
    return {
      head: session.head,
      base: session.base,
      has: (oid: string): boolean => {
        if (session.pr.commits.some((commit) => commit.oid === oid)) return true;
        scopeRevs ??= knownScopeRevs(session, changeScopeDeps(session));
        if (scopeRevs.has(oid)) return true;
        resolvedScopes ??= resolvedScopesOf(session, changeScopeDeps(session));
        return resolvedScopes.some((r) => r.left === oid || r.right === oid);
      },
    };
  };
  const highlightOneSide = async (
    dir: string,
    url: URL,
    session?: Session,
  ): Promise<HighlightPayload> => {
    const path = requireRepoPath(url.searchParams.get("path"));
    const rev = requireString(url.searchParams.get("rev"), "rev");
    const priority: HighlightPriority =
      url.searchParams.get("priority") === "background" ? "background" : "foreground";
    if (session) {
      await ensureScopeRevs(session, [rev], changeScopeDeps(session));
      rememberSessionShapes(session);
    }
    let side: HighlightPayload | null | undefined;
    try {
      [side] = await highlightSides.highlight(
        dir,
        [{ rev, path }],
        priority,
        knownHighlightRevs(session),
      );
    } catch (error) {
      if (error instanceof UnknownHighlightRevError) throw new BadRequest(error.message);
      throw error;
    }
    if (!side) throw new NotFound(`file not found: ${path} at ${rev}`);
    return side;
  };
  const highlightBulkSides = async (
    dir: string,
    body: unknown,
    session?: Session,
  ): Promise<HighlightBulkPayload> => {
    const rawSides = asHighlightBulkSides(body);
    if (session) {
      await ensureScopeRevs(
        session,
        rawSides.map((s) => s.rev),
        changeScopeDeps(session),
      );
      rememberSessionShapes(session);
    }
    try {
      return {
        sides: await highlightSides.highlight(
          dir,
          rawSides,
          "background",
          knownHighlightRevs(session),
        ),
      };
    } catch (error) {
      if (error instanceof UnknownHighlightRevError) throw new BadRequest(error.message);
      throw error;
    }
  };
  const highlightSnippetsRoute = async (
    body: unknown,
    signal?: AbortSignal,
  ): Promise<HighlightSnippetsPayload> => {
    const { snippets } = asHighlightSnippetsBody(body);
    return { snippets: await highlightService.highlightSnippets(snippets, signal) };
  };
  // Symbol outlines for definition lookup come from the same validated blob
  // pipeline as the symbols route: `createHighlightSides.outline` resolves the
  // rev/path pair against the session's known revs and delegates to
  // `HighlightService.outline`, whose transient failures reject with
  // `OutlineUnavailableError` (definition lookup treats that as unavailable).
  // `session` (when a PR's) names the revs it already knows; without one, the
  // repo resolves any rev.
  const outlineForIn =
    (dir: string, session: Session | undefined): DefinitionLookupDeps["outlineFor"] =>
    async (commit, path, priority = "background") => {
      const [outline] = await highlightSides.outline(
        dir,
        [{ rev: commit, path }],
        priority,
        knownHighlightRevs(session),
      );
      return outline ?? null;
    };
  /** The validated `path`, `line` and `column` a definition request names. */
  const definitionPositionOf = (url: URL): { path: string; line: number; column: number } => {
    const path = requireRepoPath(url.searchParams.get("path"));
    const lineRaw = url.searchParams.get("line");
    const colRaw = url.searchParams.get("column");
    if (lineRaw === null || lineRaw.trim() === "") throw new BadRequest("line is required");
    if (colRaw === null || colRaw.trim() === "") throw new BadRequest("column is required");
    const line = requirePositiveInteger(Number(lineRaw), "line");
    if (line > MAX_LINE_NUMBER) throw new BadRequest(`line must be ${MAX_LINE_NUMBER} or less`);
    const column = Number(colRaw);
    if (!Number.isInteger(column) || column < 0 || column > MAX_LINE_NUMBER) {
      throw new BadRequest("column must be a non-negative integer");
    }
    return { path, line, column };
  };
  const rabbitHoleFlowCache = createRabbitHoleFlowCache(serverDisposerScope);
  const parseReturnContextObject = (parsed: unknown, label: string): RabbitHoleReturnContext => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BadRequest(`${label} must be an object`);
    }
    const rawPath = "path" in parsed ? parsed.path : undefined;
    const rawLine = "line" in parsed ? parsed.line : undefined;
    const rawCol = "column" in parsed ? parsed.column : undefined;
    const rawCallee = "calleeName" in parsed ? parsed.calleeName : undefined;
    const rawOuter = "outerSymbol" in parsed ? parsed.outerSymbol : undefined;
    if (rawOuter !== undefined && typeof rawOuter !== "string") {
      throw new BadRequest(`${label}.outerSymbol must be a string`);
    }
    const retPath = requireRepoPath(typeof rawPath === "string" ? rawPath : null);
    const retLine = typeof rawLine === "number" ? rawLine : Number.NaN;
    const retCol = typeof rawCol === "number" ? rawCol : Number.NaN;
    const retCallee = typeof rawCallee === "string" ? rawCallee.trim() : "";
    const retOuter = typeof rawOuter === "string" ? rawOuter.trim() : undefined;
    if (
      !Number.isInteger(retLine) ||
      retLine < 1 ||
      retLine > MAX_LINE_NUMBER ||
      !Number.isInteger(retCol) ||
      retCol < 0 ||
      !retCallee
    ) {
      throw new BadRequest(`${label} has invalid line, column, or calleeName`);
    }
    const callLine = "callLine" in parsed ? parsed.callLine : undefined;
    const callColumn = "callColumn" in parsed ? parsed.callColumn : undefined;
    if (
      (callLine !== undefined || callColumn !== undefined) &&
      (typeof callLine !== "number" ||
        !Number.isInteger(callLine) ||
        callLine < 1 ||
        callLine > MAX_LINE_NUMBER ||
        typeof callColumn !== "number" ||
        !Number.isInteger(callColumn) ||
        callColumn < 0)
    ) {
      throw new BadRequest(`${label} has invalid callLine or callColumn`);
    }
    return {
      path: retPath,
      line: retLine,
      column: retCol,
      calleeName: retCallee,
      ...(typeof callLine === "number" && typeof callColumn === "number"
        ? { callLine, callColumn }
        : {}),
      ...(retOuter && retOuter.length > 0 ? { outerSymbol: retOuter } : {}),
    };
  };
  const rabbitHoleParamsOf = (
    url: URL,
  ): {
    path: string;
    line: number;
    column: number;
    direction: RabbitHoleDirection;
    onlyDirection?: boolean;
    paramIndex?: number;
    memberName?: string;
    elementCarrier?: boolean;
    transferLabel?: string;
    returnTo?: RabbitHoleReturnContext;
    returnStack?: RabbitHoleReturnContext[];
    includeBelow?: boolean;
    maxCallsiteFiles?: number;
    maxCandidates?: number;
    deepBelow?: boolean;
  } => {
    const position = definitionPositionOf(url);
    const rawDir = url.searchParams.get("direction");
    let direction: RabbitHoleDirection = "down";
    if (rawDir !== null && rawDir.trim() !== "") {
      if (rawDir !== "down" && rawDir !== "up") {
        throw new BadRequest("direction must be down or up");
      }
      direction = rawDir;
    }
    const rawParamIndex = url.searchParams.get("paramIndex");
    let paramIndex: number | undefined;
    if (rawParamIndex !== null && rawParamIndex.trim() !== "") {
      const parsed = Number(rawParamIndex);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_LINE_NUMBER) {
        throw new BadRequest("paramIndex must be a non-negative integer");
      }
      paramIndex = parsed;
    }
    const rawMemberName = url.searchParams.get("memberName")?.trim();
    const memberName = rawMemberName && rawMemberName.length > 0 ? rawMemberName : undefined;
    const rawElementCarrier = url.searchParams.get("elementCarrier");
    const elementCarrier =
      rawElementCarrier === "1" || rawElementCarrier === "true" ? true : undefined;
    const rawTransferLabel = url.searchParams.get("transferLabel")?.trim();
    const transferLabel =
      rawTransferLabel && rawTransferLabel.length > 0 ? rawTransferLabel : undefined;

    let returnTo: RabbitHoleReturnContext | undefined;
    const rawReturnToJson = url.searchParams.get("returnTo");
    if (rawReturnToJson !== null && rawReturnToJson.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawReturnToJson);
      } catch {
        throw new BadRequest("returnTo must be valid JSON");
      }
      returnTo = parseReturnContextObject(parsed, "returnTo");
    }

    let returnStack: RabbitHoleReturnContext[] | undefined;
    const rawReturnStackJson = url.searchParams.get("returnStack");
    if (rawReturnStackJson !== null && rawReturnStackJson.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawReturnStackJson);
      } catch {
        throw new BadRequest("returnStack must be valid JSON");
      }
      if (!Array.isArray(parsed)) {
        throw new BadRequest("returnStack must be an array");
      }
      if (parsed.length > 16) {
        throw new BadRequest("returnStack must have at most 16 items");
      }
      if (parsed.length > 0) {
        returnStack = parsed.map((item, idx) =>
          parseReturnContextObject(item, `returnStack[${idx}]`),
        );
      }
    }

    const rawMaxCallsiteFiles = url.searchParams.get("maxCallsiteFiles");
    let maxCallsiteFiles: number | undefined;
    if (rawMaxCallsiteFiles !== null && rawMaxCallsiteFiles.trim() !== "") {
      const parsed = Number(rawMaxCallsiteFiles);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 256) {
        throw new BadRequest("maxCallsiteFiles must be an integer between 1 and 256");
      }
      maxCallsiteFiles = parsed;
    }

    const rawMaxCandidates = url.searchParams.get("maxCandidates");
    let maxCandidates: number | undefined;
    if (rawMaxCandidates !== null && rawMaxCandidates.trim() !== "") {
      const parsed = Number(rawMaxCandidates);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 48) {
        throw new BadRequest("maxCandidates must be an integer between 1 and 48");
      }
      maxCandidates = parsed;
    }

    const rawIncludeBelow = url.searchParams.get("includeBelow");
    const includeBelow = rawIncludeBelow === "0" || rawIncludeBelow === "false" ? false : undefined;

    const rawDeepBelow = url.searchParams.get("deepBelow");
    const deepBelow = rawDeepBelow === "1" || rawDeepBelow === "true" ? true : undefined;

    return {
      ...position,
      direction,
      onlyDirection: url.searchParams.has("direction"),
      ...(paramIndex !== undefined ? { paramIndex } : {}),
      ...(memberName !== undefined ? { memberName } : {}),
      ...(elementCarrier ? { elementCarrier: true } : {}),
      ...(transferLabel !== undefined ? { transferLabel } : {}),
      ...(returnTo !== undefined ? { returnTo } : {}),
      ...(returnStack !== undefined ? { returnStack } : {}),
      ...(includeBelow !== undefined ? { includeBelow } : {}),
      ...(maxCallsiteFiles !== undefined ? { maxCallsiteFiles } : {}),
      ...(maxCandidates !== undefined ? { maxCandidates } : {}),
      ...(deepBelow ? { deepBelow: true } : {}),
    };
  };
  const runRabbitHoleLookup = (
    dir: string,
    session: Session | undefined,
    request: RabbitHoleRequest,
    scopeDiffFiles?: RabbitHoleDeps["scopeDiffFiles"],
  ): Promise<RabbitHolePayload> =>
    traceRabbitHole(request, {
      fileText: async (commit, filePath) => {
        const blob = await git.fileBlobAt(commit, filePath, dir);
        if (!blob || blob.tooLarge || blob.binary) return null;
        return blob.content;
      },
      fileBlobOid: async (commit, filePath) => {
        const oid = await git.blobAt(commit, filePath, dir);
        return oid === store.ABSENT_BLOB ? null : oid;
      },
      outlineFor: explicitOutlineFor ?? outlineForIn(dir, session),
      resolveFor: (commit, filePath, l, c, query) =>
        highlightSides.resolve(
          dir,
          { rev: commit, path: filePath },
          l,
          c,
          knownHighlightRevs(session),
          query,
        ),
      flowFor: (commit, filePath, query) =>
        highlightSides.flow(
          dir,
          { rev: commit, path: filePath },
          query,
          knownHighlightRevs(session),
        ),
      grepFiles: (commit, name, sig) =>
        diffSearch.grepFilesWithWord(name, {
          rev: commit,
          dir,
          ...(sig ? { signal: sig } : {}),
        }),
      flowCache: rabbitHoleFlowCache,
      ...(scopeDiffFiles ? { scopeDiffFiles } : {}),
    });
  const rabbitHoleRoute = async (
    session: Session,
    url: URL,
    scopes: RequestScopes,
    signal?: AbortSignal,
  ): Promise<RabbitHolePayload> => {
    const params = rabbitHoleParamsOf(url);
    const rawRev = url.searchParams.get("rev");
    const rawSide = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const resolvedScopeValue = scopeFor(session, scopes, "query.scope");

    let resolvedRev: string;
    let isLeft = rawSide === "LEFT";
    let isHistoricOutsidePr = false;
    if (!rawRev || rawRev === "head") {
      const targetRev = isLeft ? resolvedScopeValue.left : resolvedScopeValue.right;
      resolvedRev = (await git.resolveRev(targetRev, session.dir)) ?? targetRev;
    } else if (rawRev === "base") {
      isLeft = true;
      resolvedRev =
        (await git.resolveRev(resolvedScopeValue.left, session.dir)) ?? resolvedScopeValue.left;
    } else {
      await ensureScopeRevs(session, [rawRev], changeScopeDeps(session));
      const prCommits = await prCommitRefsOf(session);
      if (
        isPrRev(
          { base: session.base, head: session.head, commits: prCommits },
          rawRev,
          knownScopeRevs(session),
        )
      ) {
        resolvedRev = (await git.resolveRev(rawRev, session.dir)) ?? rawRev;
      } else {
        const historicCommit = await resolveCommit(session.dir, rawRev);
        if (!historicCommit) throw new BadRequest("rev must be a commit of this pull request");
        resolvedRev = historicCommit;
        isHistoricOutsidePr = true;
      }
      if (
        rawSide === undefined &&
        (rawRev === session.base || rawRev === resolvedScopeValue.left || rawRev.endsWith("^"))
      ) {
        isLeft = true;
      }
    }

    return runRabbitHoleLookup(
      session.dir,
      isHistoricOutsidePr ? undefined : session,
      { commit: resolvedRev, ...params, isLeft, ...(signal ? { signal } : {}) },
      isHistoricOutsidePr
        ? undefined
        : async () => {
            const load = await marks.scopeDiffLoad(
              session,
              { base: resolvedScopeValue.left, head: resolvedScopeValue.right },
              "shown",
            );
            return load.files;
          },
    );
  };
  /**
   * One definition lookup in `dir`, shared by the PR and repo routes: they
   * differ only in which revs `session` knows and which diff `scopeDiffFiles`
   * ranks candidates against (none: every candidate is `prStatus: "none"`).
   */
  const runDefinitionLookup = (
    dir: string,
    session: Session | undefined,
    request: DefinitionRequest,
    scopeDiffFiles?: DefinitionLookupDeps["scopeDiffFiles"],
  ): Promise<DefinitionPayload> =>
    findDefinitions(request, {
      fileText: async (commit, filePath) => {
        const blob = await git.fileBlobAt(commit, filePath, dir);
        if (!blob || blob.tooLarge || blob.binary) return null;
        return blob.content;
      },
      outlineFor: explicitOutlineFor ?? outlineForIn(dir, session),
      resolveFor: (commit, filePath, l, c, query) =>
        highlightSides.resolve(
          dir,
          { rev: commit, path: filePath },
          l,
          c,
          knownHighlightRevs(session),
          query,
        ),
      grepFiles: (commit, name, sig) =>
        diffSearch.grepFilesWithWord(name, {
          rev: commit,
          dir,
          ...(sig ? { signal: sig } : {}),
        }),
      ...(scopeDiffFiles ? { scopeDiffFiles } : {}),
    });
  const definitionRoute = async (
    session: Session,
    url: URL,
    scopes: RequestScopes,
    signal?: AbortSignal,
  ): Promise<DefinitionPayload> => {
    const position = definitionPositionOf(url);
    const rawRev = url.searchParams.get("rev");
    const rawSide = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const resolvedScopeValue = scopeFor(session, scopes, "query.scope");

    let resolvedRev: string;
    let isLeft = rawSide === "LEFT";
    let isHistoricOutsidePr = false;
    if (!rawRev || rawRev === "head") {
      const targetRev = isLeft ? resolvedScopeValue.left : resolvedScopeValue.right;
      resolvedRev = (await git.resolveRev(targetRev, session.dir)) ?? targetRev;
    } else if (rawRev === "base") {
      isLeft = true;
      resolvedRev =
        (await git.resolveRev(resolvedScopeValue.left, session.dir)) ?? resolvedScopeValue.left;
    } else {
      await ensureScopeRevs(session, [rawRev], changeScopeDeps(session));
      const prCommits = await prCommitRefsOf(session);
      if (
        isPrRev(
          { base: session.base, head: session.head, commits: prCommits },
          rawRev,
          knownScopeRevs(session),
        )
      ) {
        resolvedRev = (await git.resolveRev(rawRev, session.dir)) ?? rawRev;
      } else {
        // A pinned blob panel inside a PR can inspect an older blame commit in
        // `session.dir` (same as `GET blob` and `GET highlight`); reject any
        // rev that is not a real commit in the clone.
        const historicCommit = await resolveCommit(session.dir, rawRev);
        if (!historicCommit) throw new BadRequest("rev must be a commit of this pull request");
        resolvedRev = historicCommit;
        isHistoricOutsidePr = true;
      }
      if (
        rawSide === undefined &&
        (rawRev === session.base || rawRev === resolvedScopeValue.left || rawRev.endsWith("^"))
      ) {
        isLeft = true;
      }
    }

    return runDefinitionLookup(
      session.dir,
      isHistoricOutsidePr ? undefined : session,
      { commit: resolvedRev, ...position, isLeft, ...(signal ? { signal } : {}) },
      isHistoricOutsidePr
        ? undefined
        : async () => {
            const load = await marks.scopeDiffLoad(
              session,
              { base: resolvedScopeValue.left, head: resolvedScopeValue.right },
              "shown",
            );
            return load.files;
          },
    );
  };
  /** Seeds the highlight cache with the blob oids a search answered with. */
  const rememberSearchBlobs = (dir: string, response: SearchResponse): void => {
    highlightSides.remember(
      dir,
      response.results.flatMap((r) => {
        if (!r.blob) return [];
        const isLeft = r.kind === "del" || r.side === "LEFT";
        return [
          {
            rev: isLeft ? response.revs.left : response.revs.right,
            path: isLeft ? (r.oldPath ?? r.path) : r.path,
            oid: r.blob,
          },
        ];
      }),
    );
  };
  const buildFileSymbolsPayload = async (
    dir: string,
    {
      leftRev,
      rightRev,
      diffFile,
      path,
      whitespaceMode = "shown",
      knownRevs,
      onFormattingComplete,
    }: {
      leftRev: string;
      rightRev: string;
      diffFile:
        | {
            oldPath: string | null;
            path: string | null;
            status: DiffResponse["files"][number]["status"];
            binary: boolean;
            hunks: DiffResponse["files"][number]["hunks"];
            oldBlob?: string | null;
            newBlob?: string | null;
            blob?: string | null;
          }
        | undefined;
      path: string;
      whitespaceMode?: WhitespaceMode;
      knownRevs?: ReturnType<typeof knownHighlightRevs>;
      onFormattingComplete?: (runs: LineRun[]) => void;
    },
  ): Promise<FileSymbolsPayload> => {
    const oldPath = diffFile ? (diffFile.oldPath ?? diffFile.path ?? path) : path;
    const newPath = diffFile ? (diffFile.path ?? diffFile.oldPath ?? path) : path;
    const runs: LineRun[] =
      diffFile && !diffFile.binary && diffFile.hunks.length > 0
        ? extractChangeBlocks(diffFile.hunks)
        : [];

    const warmSides: { rev: string; path: string }[] = [];
    if (diffFile?.status !== "added" && oldPath && leftRev) {
      warmSides.push({ rev: leftRev, path: oldPath });
    }
    if (diffFile?.status !== "removed" && newPath && rightRev) {
      warmSides.push({ rev: rightRev, path: newPath });
    }
    if (warmSides.length > 0) {
      void highlightSides.highlight(dir, warmSides, "foreground", knownRevs).catch(() => undefined);
    }

    const sideOutline = (rev: string, sidePath: string): Promise<ServerBlobOutline | null> =>
      rev
        ? highlightSides
            .outline(dir, [{ rev, path: sidePath }], "background", knownRevs)
            .then(([out]) => out ?? null)
            .catch(() => null)
        : Promise.resolve(null);
    const [oldOutline, newOutline, formattingOnlyRuns, movesRes] = await Promise.all([
      sideOutline(leftRev, oldPath),
      sideOutline(rightRev, newPath),
      leftRev && rightRev
        ? highlightSides
            .formatting(
              dir,
              { rev: leftRev, path: oldPath },
              { rev: rightRev, path: newPath },
              runs,
              onFormattingComplete ? "background" : "foreground",
              knownRevs,
              onFormattingComplete,
            )
            .catch(() => [])
        : Promise.resolve<LineRun[]>([]),
      leftRev && rightRev
        ? moveService.peek(
            {
              repoDir: dir,
              baseRev: leftRev,
              headRev: rightRev,
              whitespaceMode,
            },
            { allowIncomplete: true },
          )
        : Promise.resolve(null),
    ]);
    const rows = diffFile ? diffFile.hunks.flatMap((h) => h.lines) : [];
    const changed =
      oldOutline === null && newOutline === null
        ? []
        : changedSymbols(oldOutline, newOutline, rows, {
            moves: movesRes?.moves,
            oldPath: diffFile ? diffFile.oldPath : oldPath,
            newPath: diffFile ? diffFile.path : newPath,
            formattingOnlyRuns,
          });
    const oldBlob =
      diffFile?.oldBlob && diffFile.oldBlob !== store.ABSENT_BLOB
        ? diffFile.oldBlob
        : (oldOutline?.blob ?? null);
    const newBlob =
      diffFile?.newBlob && diffFile.newBlob !== store.ABSENT_BLOB
        ? diffFile.newBlob
        : diffFile?.blob && diffFile.blob !== store.ABSENT_BLOB
          ? diffFile.blob
          : (newOutline?.blob ?? null);
    return {
      oldBlob,
      newBlob,
      oldOutline: toWireBlobOutline(oldOutline),
      newOutline: toWireBlobOutline(newOutline),
      changed,
      formattingOnlyRuns,
    };
  };

  const repoProducerSessions = createCache<string, ProducerSession>(
    {
      name: "repoLineHistoryProducers",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 64,
    },
    { account, scope: serverDisposerScope, now },
    (dir) => dir,
  );
  const repoProducerSessionFor = (dir: string): ProducerSession => {
    const cached = repoProducerSessions.peek(dir)?.value;
    if (cached) return cached;
    const created: ProducerSession = {
      dir,
      pr: { commits: [] },
      owner: { scope: serverDisposerScope, account },
    };
    repoProducerSessions.put(dir, { kind: "ok", value: created });
    return created;
  };

  /**
   * GET /api/repos/:owner/:repo/definition: a definition lookup at any
   * revision of the clone, outside a PR. `diffOid` (with `parent`, as the
   * commit routes take it) ranks candidates against that commit's diff.
   */
  const repoDefinitionRoute = async (
    dir: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<DefinitionPayload> => {
    const position = definitionPositionOf(url);
    const rev = requireString(url.searchParams.get("rev"), "rev");
    const side = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    // A commit, not any object: the lookup greps and reads files there.
    const commit = await resolveCommit(dir, rev);
    if (!commit) throw new BadRequest(`unknown revision: ${rev}`);
    const diffOid = url.searchParams.get("diffOid");
    let scopeDiffFiles: DefinitionLookupDeps["scopeDiffFiles"];
    if (diffOid) {
      const diffCommit = await resolveCommit(dir, diffOid);
      if (!diffCommit) throw new BadRequest(`unknown commit: ${diffOid}`);
      // Validated now: a bad parent is the request's 400, not a lookup failure.
      const { parent } = await review.commitParentFor(
        dir,
        diffCommit,
        url.searchParams.get("parent"),
      );
      scopeDiffFiles = async () =>
        (await review.commitDiffFor(dir, diffCommit, { ignoreWhitespace: false, parent })).files;
    }
    return runDefinitionLookup(
      dir,
      undefined,
      {
        commit,
        ...position,
        isLeft: side === "LEFT" || (side === undefined && rev.endsWith("^")),
        signal,
      },
      scopeDiffFiles,
    );
  };
  const repoRabbitHoleRoute = async (
    dir: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<RabbitHolePayload> => {
    const params = rabbitHoleParamsOf(url);
    const rev = requireString(url.searchParams.get("rev"), "rev");
    const side = optionalSide(url.searchParams.get("side") ?? undefined, "side");
    const commit = await resolveCommit(dir, rev);
    if (!commit) throw new BadRequest(`unknown revision: ${rev}`);
    const diffOid = url.searchParams.get("diffOid");
    let scopeDiffFiles: RabbitHoleDeps["scopeDiffFiles"];
    if (diffOid) {
      const diffCommit = await resolveCommit(dir, diffOid);
      if (!diffCommit) throw new BadRequest(`unknown commit: ${diffOid}`);
      const { parent } = await review.commitParentFor(
        dir,
        diffCommit,
        url.searchParams.get("parent"),
      );
      scopeDiffFiles = async () =>
        (await review.commitDiffFor(dir, diffCommit, { ignoreWhitespace: false, parent })).files;
    }
    return runRabbitHoleLookup(
      dir,
      undefined,
      {
        commit,
        ...params,
        isLeft: side === "LEFT" || (side === undefined && rev.endsWith("^")),
        signal,
      },
      scopeDiffFiles,
    );
  };

  const useSessionCache = sessionCacheOption ?? storage !== undefined;
  // The cap-only post-clone sweep (design §3) only exists to wire up when a
  // janitor was actually handed in — `createOpenFn()` with no argument (the
  // default `defaultOpen` inside sessions.ts) is exactly today's behavior.
  const owners = explicitOwners ?? createPrOwners({ host: () => account.host().host });
  let onBackgroundRebuild:
    | ((
        ref: PrRef,
        session: GitHubSession,
        stillCurrent: () => boolean,
        refillChecks?: boolean,
      ) => void)
    | undefined;
  const buildSession =
    explicitOpenFn ??
    createOpenFn({
      ...(storage ? { onCloneComplete: (dir: string) => storage.onCloneComplete(dir) } : {}),
      ...(deepen ? { deepen, historyPolicy: effectiveHistoryPolicy } : {}),
      ...(cloneRemoteUrl ? { cloneRemoteUrl } : {}),
      scope: serverDisposerScope,
      connectivity,
      capabilities: hostCapabilities(),
    });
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
              owner: { scope: serverDisposerScope, account: acct },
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
    owners,
    // Every open and rebuild names its identity's deps (`boundDepsOf`), resolved once by
    // its caller; these are the parts every identity shares.
    () => ({
      connectivity,
      scope: serverDisposerScope,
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
    },
  );

  /**
   * The server's one provider decision (`createChangeDispatch`): every entry naming a change (a
   * route's path, a batch key, `?pr=`, a presence key, the launch target, an open) resolves it
   * here, before any identity is chosen, a lease taken or a session opened. GitHub's host is
   * read only for what names GitHub.
   */
  const changeDispatch = createChangeDispatch({
    providers,
    host: () => account.host().host,
    origin: () => account.host().web,
  });
  /** Local changes' sessions, beside GitHub's session manager and never in it. */
  const localSessions = createLocalSessions({
    dispatch: changeDispatch,
    owners,
    scope: serverDisposerScope,
    // A publication names its own change, so a tab of GitHub's PR with the same display never
    // takes it for its own.
    onPublish: (id, stamp) => eventBroker.publishReviewPublished(id, { stamp }),
  });
  /** The GitHub PR `ref` on the served host (`ChangeDispatch.github`). */
  const githubId = (ref: PrRef): GitHubChangeId => changeDispatch.github(ref);
  /**
   * Opens `id`'s session ahead of any request for it, through its provider: a local change builds
   * through its registration, choosing no identity and taking no lease; a GitHub PR runs
   * `onGitHub`. Every pre-open (the launch PR, a deferred launch) comes through here.
   */
  const preOpen = (
    id: ChangeId,
    onGitHub: (ref: PrRef) => Promise<Session | null>,
  ): Promise<Session | null> => (id.kind === "local" ? localSessions.open(id) : onGitHub(id.ref));
  /** Local provider `provider` as the user reads it: its label, else its registered name. */
  const providerLabel = (provider: string): string => providers.get(provider)?.label ?? provider;
  // oxlint-disable-next-line purr/no-adhoc-state -- index: each local provider's description by name, fixed by its registration and the route table
  const localDescriptions = new Map<string, ChangeDescription>();
  /**
   * How `id` is served: whether it needs an account, the capabilities it is served (the one
   * answer every ref, session payload, route gate and narrowing reads), and its provider's name.
   * A local change is served its provider's column less any capability some route needing it has
   * no local handler for (`changeRoutes`), so the client never offers a surface that would only
   * fail; a GitHub PR, the host's column. The only reader of a local provider's own column.
   */
  const describeChange = (id: ChangeId): ChangeDescription => {
    if (id.kind === "github") {
      return {
        needsAccount: kindNeedsAccount(id.kind),
        capabilities: hostCapabilities(),
        providerName: GITHUB_PROVIDER_NAME,
      };
    }
    const known = localDescriptions.get(id.provider);
    if (known !== undefined) return known;
    const column = changeDispatch.registrationOf(id).capabilities;
    const capabilities: Record<ProviderCapability, boolean> = { ...column };
    for (const entry of Object.values(changeRoutes)) {
      if (entry.local !== undefined) continue;
      for (const name of entry.needs ?? []) capabilities[name] = false;
      if (entry.bodyNeeds !== undefined) capabilities[entry.bodyNeeds.capability] = false;
    }
    const described = {
      needsAccount: kindNeedsAccount(id.kind),
      capabilities,
      providerName: providerLabel(id.provider),
    };
    localDescriptions.set(id.provider, described);
    return described;
  };
  /** `id`'s ref as the server sends it, carrying how it is served (`describeChange`). */
  const wire = (id: ChangeId): WireRef => wireRef(id, describeChange(id));

  /**
   * A checks answer for `session`: the observation `checks`, with the state changes the viewer
   * may make from the state it observed (`stateActionsOf`), as the change is served.
   */
  const checksAnswer = (session: Session, checks: PolledChecks): PrChecksPayload => ({
    ...checks,
    stateActions: stateActionsOf(
      {
        state: checks.prState ?? WIRE_STATES[session.pr.state],
        isDraft: checks.isDraft ?? session.pr.draft ?? false,
        viewerCanUpdate: session.pr.viewerCanUpdate,
      },
      review.isGitHubSession(session)
        ? hostCapabilities()
        : describeChange(session.change).capabilities,
    ),
  });
  /** `ref`'s checks answer: what its poller last observed, as `checksAnswer` offers it. */
  const checksOf = (session: Session, ref: PrRef): PrChecksPayload =>
    checksAnswer(session, poller.checks(ref));
  /** `wire`, or null for a GitHub PR no locator names (`wireRefOrNull`). */
  const wireOrNull = (id: ChangeId): WireRef | null => wireRefOrNull(id, describeChange(id));
  /**
   * `session`'s payload: its provider's column, its ledger's stamp, its ref, and what its provider
   * adds under its own name. Read from `session`'s own ledger, never by opening the change again,
   * under the admission it was entered with: once a release of that ownership begins, before or
   * while it is read, it is refused (`NotOwnerError`), never answered with the retiring epoch.
   */
  const localSessionPayload = async (
    session: LocalSession,
    mode: WhitespaceMode,
  ): Promise<SessionPayload> => {
    const id = session.change;
    const requireServing = (): void => {
      if (session.ledger.closing) throw new NotOwnerError(changeKey(id));
    };
    requireServing();
    const { value, stamp } = await session.ledger.read((s) =>
      sessionPayloadOf(s, (m) => review.commitViews(s, m), mode),
    );
    const { source } = session;
    const fields = source.sessionFields
      ? await fromProvider(id.provider, async () => source.sessionFields?.())
      : undefined;
    requireServing();
    const ref = wire(id);
    return {
      ...value,
      stamp,
      capabilities: ref.capabilities,
      // No poller tracks a local change: what moves it reaches the client as events.
      connection: null,
      statusPolled: false,
      ref,
      ...(fields === undefined ? {} : { provider: { [id.provider]: fields } }),
    };
  };
  /**
   * A local change's review: its provider's pending review, threads, conversation and timeline,
   * narrowed to the capabilities it is served (`describeChange`), stamped as GitHub's read is (the revision taken before reading), so
   * it confirms every write acknowledged before it began.
   */
  const localReviewPayload = async (session: LocalSession): Promise<ReviewPayload> => {
    const stamp = { epoch: processEpoch, revision: nextReviewRevision(session.change) };
    const ops = session.source.operations;
    const [pending, threads, conversation, timeline] = await Promise.all([
      ops.pendingReview(),
      ops.threads(),
      ops.conversation(),
      ops.timeline(),
    ]);
    return {
      ...narrowReviewPayload(
        { pending, threads, conversation, timeline },
        describeChange(session.change).capabilities,
      ),
      stamp,
    };
  };
  /** A mark write's response, recorded at the ledger revision it committed. */
  const markWritten = ({ response, committed }: ReviewWriteResult): LocalWritten => ({
    answer: response,
    receipt: { committed },
  });
  /**
   * The review revision a local write is acknowledged at (the review's process domain), taken
   * once its change is made and before anything acknowledges it.
   */
  const localAck = (session: LocalSession): number => nextReviewRevision(session.change);
  /**
   * `acknowledge` for a local write that committed: its failure is the write's `CommittedError`,
   * at the change's ledger revision, so the operation id stays committed and a retry is not run
   * again.
   */
  const afterLocalCommit = async <T>(session: LocalSession, acknowledge: () => Promise<T>) => {
    try {
      return await acknowledge();
    } catch (error) {
      throw new CommittedError(session.ledger.revision, error);
    }
  };
  /**
   * `write`, a failure the change's state store reports committed (`committedInLocalState`:
   * its refs moved, whatever failed after) answered as the write's `CommittedError`.
   */
  const storeCommitted = async <T>(session: LocalSession, write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof CommittedError || !committedInLocalState(error)) throw error;
      // Other tabs of the change read it again.
      eventBroker.publishReviewChanged(session.change);
      throw new CommittedError(session.ledger.revision, error);
    }
  };
  /**
   * A local change read again after a write of its session's own facts, so the write's answer
   * serves them. A read-back that fails leaves the change stale, rebuilt on its next request:
   * the write itself stands.
   */
  const readBack = (change: LocalChangeId): Promise<void> =>
    localSessions.refresh(change).then(
      () => undefined,
      () => undefined,
    );
  /** A local change's review after a write that committed: re-read, acknowledged (`localAck`). */
  const acknowledgeLocalWrite = (session: LocalSession): Promise<LocalWritten> => {
    const ack = localAck(session);
    // Other tabs of the change read it again.
    eventBroker.publishReviewChanged(session.change);
    return afterLocalCommit(session, async () => {
      const receipt = {
        committed: session.ledger.revision,
        ack: { epoch: processEpoch, revision: ack },
      };
      const answer: ReviewWriteAnswer = { ...(await localReviewPayload(session)), receipt };
      return { answer, receipt };
    });
  };
  // Each change's last released ownership, so a lookup under its epoch is answered from what it
  // recorded: its outcomes and receipts only, bounded by count and age.
  const releasedOperations = createReleasedOperations();
  const stopKeepingReleased = owners.onRelease((ledger) => {
    releasedOperations.keep(ledger.key, {
      epoch: ledger.epoch,
      ops: ledger.ops,
      ...(ledger.state.recentOps === undefined ? {} : { recentOps: ledger.state.recentOps }),
      unresolved: localSessions.needsRecovery(ledger),
    });
  });
  serverDisposerScope.add(stopKeepingReleased);
  /**
   * A write operation's outcome (`GET …/review/ops/<id>?epoch=<n>`) for the change whose ledger key
   * is `key`. At the epoch of `ledger`, the ownership this process holds, its registry answers; a
   * pending id of an ownership a write left unresolved is `recovery-required`, since it settles
   * only once the change is acquired again. At another epoch: what the released ownership under it
   * recorded, then the receipts written with the effects (the review state's `recentOps`, and
   * `stored`'s: what a local change's files record). With none, `unknown-owner`: not known, never
   * "did not run".
   */
  const operationStatus = <Stored extends OperationOutcome = OperationOutcome>(
    ledger: Ledger | undefined,
    key: string,
    id: string,
    epochParam: string | null,
    stored?: () => Stored | undefined,
  ): OperationStatus | Stored => {
    const epoch = epochParam !== null ? Number(epochParam) : null;
    if (epoch === null || Number.isNaN(epoch)) return { status: "unknown-owner" };
    const released = releasedOperations.get(key);
    /** What the receipts written with the effects say of `id`, if anything. */
    const receipt = (): OperationOutcome | Stored | undefined => {
      const recent = ledger
        ? ledger.state.recentOps?.find((op) => op.id === id)?.committed
        : released?.receipts.get(id);
      if (recent !== undefined) return { status: "committed", receipt: { committed: recent } };
      return stored?.();
    };
    if (ledger?.epoch === epoch) {
      const recorded = ledger.ops.peek(id);
      if (recorded?.status === "pending" && localSessions.needsRecovery(ledger)) {
        return { status: "recovery-required" };
      }
      // An outcome this ownership recorded answers, unless it is lost (evicted, `unknown`): a
      // receipt still says it ran. Only then is an id never seen recorded refused, so a late
      // request under it is refused.
      if (recorded !== undefined && recorded.status !== "unknown") return recorded;
      return receipt() ?? ledger.ops.lookup(id);
    }
    if (released?.epoch === epoch) {
      const outcome = released.outcomes.get(id);
      if (outcome !== undefined && outcome.status !== "pending" && outcome.status !== "unknown") {
        return outcome;
      }
      // Still unresolved: nothing has acquired the change since to recover it.
      if (outcome?.status === "pending" && released.unresolved && !ledger) {
        return { status: "recovery-required" };
      }
      if (outcome?.status === "unknown") return receipt() ?? outcome;
    }
    return receipt() ?? { status: "unknown-owner" };
  };
  /**
   * The change a local change's operation published in its place (`DeclaredOutcome.replacedBy`)
   * on the wire, as a replacement answer names it: change `number` of `change`'s provider and
   * name (`siblingChangeId`). Shown as `display` when given (the replaced change's own, read at
   * no cost: an operation's own answer reads nothing after its commit point). Otherwise as its
   * provider shows it now, asked best effort, or by its provider and name when that fails: the
   * answer never fails for the lookup.
   */
  const replacementRef = async (
    change: LocalChangeAddress,
    number: number,
    display?: LocalChangeId["display"],
  ): Promise<WireRef | undefined> => {
    const named = siblingChangeId(
      change,
      number,
      display ?? { owner: change.provider, repo: change.name },
    );
    if (named === undefined) return undefined;
    if (display === undefined) {
      try {
        const resolved = await changeDispatch.resolveLocator(named.locator);
        if ("id" in resolved) return wire(resolved.id);
      } catch {
        // Named as below.
      }
    }
    return wire(named);
  };
  /**
   * Registers a write's operation id (`?op=<id>&epoch=<n>`) on `ledger`, the change's ledger this
   * process holds. Another owner's epoch (or none held) is refused (409 `stale_epoch`); an id seen
   * before answers its recorded outcome. `admitted` runs once the epoch is current, before the id
   * is registered. Answers the operation to settle (`settleOperation`), or null once the request
   * has been answered.
   */
  const registerOperation = (
    res: ServerResponse,
    ledger: Ledger | undefined,
    id: string,
    epochParam: string,
    admitted: (ledger: Ledger) => void = () => {},
  ): { ledger: Ledger; ops: OperationRegistry; id: string } | null => {
    const epoch = Number(epochParam);
    if (!ledger || Number.isNaN(epoch) || ledger.epoch !== epoch) {
      sendStaleEpoch(res, ledger?.epoch ?? null);
      return null;
    }
    const prior = ledger.ops.register(id);
    if (prior) {
      if (prior.status === "pending") {
        sendJson(res, 409, {
          code: "pending" satisfies WriteRefusalCode,
          error: responseError("this change is still being saved").message,
        });
      } else if (prior.status === "refused") {
        sendJson(res, 409, {
          code: "refused" satisfies WriteRefusalCode,
          error: responseError("this change was not saved").message,
        });
      } else if (prior.status === "ahead") {
        // Nothing was registered: the client sends again under an id its clock issues later.
        sendJson(res, 409, {
          code: "op_issued_ahead" satisfies WriteRefusalCode,
          error: responseError("this computer's clock is ahead of purr's; nothing was saved")
            .message,
        });
      } else if (prior.status === "unknown") {
        sendJson(res, 409, {
          code: "outcome-unknown" satisfies WriteRefusalCode,
          error: responseError("this change may or may not have been saved").message,
        });
      } else {
        sendCommittedOperation(res, prior);
      }
      return null;
    }
    admitted(ledger);
    return { ledger, ops: ledger.ops, id };
  };
  /** Local change `id` as a change route reads it, its writes run in the change's lane. */
  const laneRouteChange = (id: LocalChangeId, session: LocalSession): RouteChange =>
    localRouteChange(id, session, (run) => localSessions.write(session, async () => await run()));
  /**
   * A line's history (blame through its commits), streamed: the same for every change, read in
   * its session's clone against the snapshot the request was made on.
   */
  const lineHistoryRoute = async (
    res: ServerResponse,
    url: URL,
    body: unknown,
    id: ChangeRef,
    change: RouteChange,
    snapshot: string | null,
  ): Promise<void> => {
    const { session } = change;
    // Checked once, before it streams.
    requireSnapshot(snapshot, () => session.snapshotId);
    try {
      await prepareScopes(id, session, url, body, "GET line-history");
      const known = await requireKnownRev(session, url.searchParams.get("rev"));
      // The walk id hashes the start: one commit, one spelling (`B^` and B's parent's oid).
      const rev = await resolveRev(session.dir, known);
      if (!rev) throw new BadRequest(`unknown revision: ${known}`);
      const path = await requireKnownPath(change, url.searchParams.get("path"));
      let params: LineHistoryParams;
      try {
        params = parseLineHistoryParams(url, rev, path);
      } catch (error) {
        if (error instanceof LineHistoryParamError) throw new BadRequest(error.message);
        throw error;
      }
      ensureHistoryOnDemand(session);
      return await serveLineHistory(res, session, params, {
        correspond: correspondenceService(),
      });
    } catch (error) {
      // Blame can't run in this repository at all: the request's 400.
      if (error instanceof git.BlameConfigError && !res.headersSent) {
        throw new BadRequest(error.message);
      }
      throw error;
    }
  };

  /** A PR's conversations: those of its binding as it stands, `live`. */
  const prConversationOwner = (ref: PrRef, live: BindingIncarnation): ConversationOwner => ({
    key: `${legacyKey(ref)}@${live.incarnation}`,
    stands: () => bindings.incarnationOf(ref)?.incarnation === live.incarnation,
    hold: () => bindings.hold(ref),
  });
  /** A local change's conversations: those of this process's ownership of it. */
  const localConversationOwner = (id: LocalChangeId): ConversationOwner => {
    const ledger = owners.getChange(id);
    return {
      key: `${changeKey(id)}@${ledger === undefined ? "" : String(ledger.epoch)}`,
      stands: () => ledger !== undefined && owners.getChange(id) === ledger,
      hold: () => () => {},
    };
  };
  /**
   * Starts a conversation on the view the page shows: the snapshot and the resolution it names
   * must be the ones served, unless this very start was already made (`AiStartBody.start`).
   */
  const startConversation = async (
    owner: ConversationOwner,
    id: ChangeRef,
    url: URL,
    body: unknown,
    snapshot: string | null,
    sessionOf: () => Promise<Session>,
  ): Promise<AiStarted> => {
    const { start, feature, subject, resolution, scope: named = null } = startBodyOf(body);
    if (snapshot === null) throw new BadRequest("missing snapshot");
    return await conversations.start({
      owner,
      start,
      feature,
      subject,
      view: { snapshotId: snapshot, resolution, scope: named },
      prepare: async () => {
        const session = await sessionOf();
        // Once: the conversation keeps this session's revisions, the ones the page showed, even
        // if another session serves the change by the time its scope is read.
        requireSnapshot(snapshot, () => session.snapshotId);
        const scopes = await prepareScopes(id, session, url, body, "POST ai/conversations");
        const scope = scopeFor(session, scopes, "body.scope");
        if (resolutionOf(scope) !== resolution) throw new AiRefusedError("ai-view-changed");
        return {
          repo: { dir: session.dir, before: scope.left, after: scope.right },
          title: session.pr.title,
        };
      },
    });
  };
  /**
   * An AI route: whose conversations a request reaches, then what it asks of them. It is served
   * by the change's binding as it stands and opens nothing, so following a turn never holds the
   * change; a request that changes something names the account, identity and binding it acts in.
   */
  const aiRoute = (
    serve: (
      owner: ConversationOwner,
      request: Pick<LocalRequest, "res" | "url" | "params" | "body">,
    ) => unknown,
  ): Pick<ChangeRouteEntry, "scopedRead"> & { github: GitHubServe; local: LocalServe } => ({
    scopedRead: true,
    github: {
      direct: async (request) =>
        answerRoute(request.res, serve(admitConversation(request), request)),
    },
    local: { unadmitted: async (request) => serve(localConversationOwner(request.id), request) },
  });
  /** The conversations a PR's request reaches; one that changes something is admitted strictly. */
  const admitConversation = ({ req, ref, scopedRead }: GitHubRequest): ConversationOwner => {
    if (scopedRead === null) throw new BindingGoneError();
    if (req.method !== "GET") requireNamedBinding(req, account.host().host, scopedRead);
    return prConversationOwner(ref, scopedRead);
  };

  /**
   * Runs declared operation `name` in the change's lane. What it moved (the change's head, its
   * commits) is served before it answers, so the next read and a mark's head check see it. A
   * change it made in this one's place is answered by its ref, in its answer and its receipt.
   */
  const runDeclared = async (
    session: LocalSession,
    name: string,
    body: unknown,
  ): Promise<LocalWritten> => {
    const run = session.source.declared?.[name];
    if (!run) throw new UnservedOperationError(`POST ${session.change.provider}/${name}`);
    const made = await localSessions.write(session, async () => {
      // An operation its state store reports committed moved the change even though it failed
      // after: what it moved is served first, then it answers as committed.
      // A refusal thrown before the operation's promise is made is the same refusal.
      const ran = await (async () => await run(body))().then(
        (outcome) => ({ outcome }),
        (error: unknown) => {
          if (committedInLocalState(error)) return { error };
          // Refused by the change's state: nothing was written, and the provider says why.
          if (error instanceof OperationRefusedError) {
            throw new BadRequest(error.message, "operation-refused");
          }
          throw error;
        },
      );
      // One that published another change in this one's place leaves nothing here to serve.
      if ("outcome" in ran && ran.outcome?.replacedBy !== undefined) return ran.outcome;
      // One that changed this change in place: served from its new state, and announced.
      try {
        await afterLocalCommit(session, () => localSessions.refresh(session.change));
      } finally {
        eventBroker.publishReviewChanged(session.change);
      }
      if ("error" in ran) throw new CommittedError(session.ledger.revision, ran.error);
      return ran.outcome;
    });
    const committed = session.ledger.revision;
    if (made?.replacedBy === undefined) return { answer: { ok: true }, receipt: { committed } };
    // A replacement: answered with the change it published, built from what it published with
    // nothing read after its commit point. Once the answer is out, windows are told this change
    // moved (an offer of it is read again), its ownership is let go, and what nothing
    // needs of it pruned.
    const replacedBy = await replacementRef(
      session.change,
      made.replacedBy,
      session.change.display,
    );
    const id = session.change;
    const answer: DeclaredOperationAnswer = {
      ok: true,
      ...(replacedBy === undefined ? {} : { replacedBy }),
    };
    return {
      answer,
      receipt: { committed, ...(replacedBy === undefined ? {} : { replacedBy }) },
      afterAnswer: () => {
        eventBroker.publishStatusChanged(id);
        void owners
          .release(changeKey(id))
          .then(() => pruneRetired(id.provider))
          .catch((error: unknown) => {
            console.error(`purr: ${id.locator} could not be let go`, error);
          });
      },
    };
  };
  /**
   * A local tab's part of a tab batch (`GET /api/activity`, `GET /api/prs/identity`), or undefined
   * when its change can't be read now: another purr owns it, its provider fails, or its session is
   * being let go or can't be rebuilt. The batch still answers every other tab. The tab keeps its
   * saved identity, but shows no activity dot until a later poll answers it; its own requests
   * name the failure once it is opened. Any other failure (outside a provider's own code, which
   * `fromProvider` names as the provider's) is a bug: logged, and the tab left out all the same.
   */
  const batchPart = async <T>(locator: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      const expected =
        error instanceof LocalProviderError ||
        error instanceof OwnedElsewhereError ||
        error instanceof OwnerBudgetError ||
        error instanceof LocalSessionStaleError ||
        error instanceof NotOwnerError;
      // The locator is the request's: an argument, quoted, never part of the format string.
      if (!expected) {
        console.error("purr: %s was left out of a tab batch", JSON.stringify(locator), error);
      }
      return undefined;
    }
  };
  /**
   * `?prs=` dispatched locator by locator, in request order: GitHub's PRs and local changes. A
   * locator that does not parse is a 400 (a client bug); one this server does not serve (another
   * host, a change its provider does not find) is left out, as an inaccessible PR is, and so is
   * one whose provider fails to look it up (`batchPart`).
   */
  const dispatchedPrKeys = async (raw: string | null): Promise<{ key: string; id: ChangeId }[]> => {
    // Classified key by key at once, as locators only (text spellings are `?refs=`'s); only local
    // providers' lookups are awaited, together.
    const classified = splitPrKeys(raw).map((key) => ({
      key,
      named: changeDispatch.classifyLocator(key),
    }));
    const answered = await Promise.all(
      classified.map(async ({ key, named }) => ({
        key,
        resolution: await batchPart(key, async () => resolveClassified(named)),
      })),
    );
    const dispatched: { key: string; id: ChangeId }[] = [];
    for (const { key, resolution } of answered) {
      if (resolution === undefined) continue;
      if ("refused" in resolution) {
        if (resolution.refused.status === 400) throw new BadRequest("invalid PR locator in prs");
        continue;
      }
      dispatched.push({ key, id: resolution.id });
    }
    return dispatched;
  };
  /** GitHub's PRs among dispatched keys, as GitHub's registries key them. */
  const githubKeysOf = (dispatched: readonly { key: string; id: ChangeId }[]): AskedPr[] =>
    dispatched.flatMap(({ key, id }) =>
      id.kind === "github" ? [{ locator: key, ref: id.ref }] : [],
    );
  /** Whether `text` names a change served without an account (`classifiedNeedsAccount`). */
  const servedWithoutAccount = (text: string): boolean =>
    !classifiedNeedsAccount(changeDispatch.classifyLocator(text.trim()));
  /** `id`'s current session, entered (`localSessions.enter`) only for as long as it is read. */
  const enteredSession = async (id: LocalChangeId): Promise<LocalSession> => {
    const { session, end } = await localSessions.enter(id);
    end();
    return session;
  };
  /** A local change's tab activity, from its session: no checks and no events of GitHub's. */
  const localActivity = async (id: LocalChangeId): Promise<PrActivityPayload> => {
    const { pr, head } = await enteredSession(id);
    return {
      headOid: head,
      updatedAt: pr.updatedAt,
      title: pr.title,
      prState: WIRE_STATES[pr.state],
      checksOverall: "none",
      events: [],
      ref: wire(id),
    };
  };
  /** A local change's tab identity, from its session. */
  const localIdentity = async (id: LocalChangeId): Promise<PrIdentity> => {
    const { pr, head } = await enteredSession(id);
    return {
      title: pr.title,
      state: WIRE_STATES[pr.state],
      author: pr.author?.login ?? null,
      isDraft: pr.draft ?? false,
      headRefOid: head,
      headRefName: pr.headBranch,
      baseRefName: pr.baseBranch,
      updatedAt: pr.updatedAt,
      asOf: new Date(now()).toISOString(),
      ref: wire(id),
    };
  };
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
      serverDisposerScope,
      useSessionCache,
      sessions,
      getReviewPayload,
      onReviewAdopted: (session, payload) => rememberReview(session, ref, payload),
    });
  };
  /** Replays a freshly acquired PR's outbox (set with the replay machinery below). */
  let replayAcquired: ((ledger: Ledger, host: string) => void) | undefined;
  // A released PR drops its session here (spec §2.5 step 3): the next
  // request acquires it again. A local change's release is its own sessions'
  // (`createLocalSessions`): nothing of GitHub's.
  const stopOwnerReleases = owners.onRelease((_ledger, change) => {
    sweepConversations();
    if (change.kind !== "github") return;
    const { ref } = change;
    sessions.drop(ref);
    forgetViewerReviews(ref);
    // Another process may own the PR next: owed-Viewed records are read again on reacquiring.
    for (const ctx of identities.live())
      perIdentity(ctx).dispatch.viewedSync.released(legacyKey(ref));
    // Its session gone, a binding no window shows goes too, memory only (S4-05).
    bindings.evictIdle([ref]);
  });
  // A local change's acquisition consults no GitHub session, outbox, replay or identity: its
  // provider recovered it, and its publications are named by its own sessions.
  const stopOwnerAcquires = owners.onAcquire((ledger, host, change) => {
    if (change.kind !== "github") return;
    const { ref } = change;
    ledger.onPublish((stamp) => {
      eventBroker.publishReviewPublished(change, { stamp });
      const current = sessions.peek(ref);
      if (current) startCarryOver(ref, current);
    });
    try {
      // A fresh acquisition: no live process is posting this PR's outbox, so a `sending`
      // mark left here is a crashed process's.
      outbox.settleAbandonedSending(ledger.repo, ledger.number, hostStateDir(host));
    } catch (error) {
      console.error(`purr: clearing ${ledger.key}'s outbox marks failed`, error);
    }
    replayAcquired?.(ledger, host);
  });
  // Storage's own methods read this reference lazily (at call time), so
  // attaching it here — before `sessions.open` can run for the very first
  // time, below — is enough for both the routes and
  // `src/launch.ts#launchWeb`'s later, deferred `storage.sweep()` to see a
  // real protected set (storage.ts's own `createStorageJanitor` doc
  // explains why attachment can't happen any earlier than this).
  storage?.attachSessions(sessions, () => account.host().host);

  // Design 2026-09-24 §5: a shallow clone's since baselines are provisional
  // until its history completes, then every open session on that clone
  // re-resolves and the client is told. `completedHistories` lets every later
  // request reconcile a session the notification missed (one still opening
  // when it fired) without asking git on every request.
  const completedHistories = new Set<string>();
  const historyComplete = async (dir: string): Promise<boolean> =>
    completedHistories.has(dir) && !(await git.depthLimited(dir));
  const publishScopeChanged = ({
    owner,
    repo,
    number,
    ...event
  }: PurrEventPayloadMap["scope-baseline-changed"]): void =>
    eventBroker.publishScopeBaselineChanged(githubChangeRef({ owner, repo, number }), event);
  /**
   * What every PR request needs from the since resolver before its handler
   * reads it from the cache: the session reconciled with its clone, every
   * since scope the request names resolved, and every since R/T it names
   * directly present again (regenerated or re-fetched after a gc).
   */
  const prepareScopes = async (
    change: ChangeRef,
    session: Session,
    url: URL,
    body: unknown,
    route: string,
  ): Promise<RequestScopes> => {
    // A GitHub change is read as the identity serving it, and its shallow clone's baselines are
    // reconciled first. A local change's clone holds its whole history, and it reads as no one.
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
    const params = routeScopeParams(route);
    await ensureScopesForRequest(session, url, body, params, scopeDeps, served?.ctx.github);
    await ensureScopeRevs(session, revParamsOf(url), scopeDeps);
    // The changed-since signal maps each group into its since view, which
    // must be resolved before a handler reads the signal.
    await ensureSignalScopes(session, scopeDeps);
    return requestScopes(session, url, body, params);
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

  /** Per (PR, commit): the completed-run fingerprint last announced. Owned by this server; cleared on close. */
  const lastCompletedFingerprints = new Map<string, string>();
  /** PRs whose per-commit rollup re-read is failing — the log fires once per streak, like the poller's. */
  const rollupRefreshFailing = new Set<string>();
  sessions.onDrop((ref) => annotationsCache.forget(ref));
  /** PRs whose background review refresh is failing — the log fires once per streak, like the poller's. */
  const reviewRefreshFailing = new Set<string>();
  let triggerBackgroundReviewRefresh: ((entry: SessionEntry, ref: PrRef) => void) | undefined;

  /** After purr publishes a review GitHub records (see `src/reviewPublisher.ts`). */
  const reviewPublished = createReviewPublisher({
    served: (ref) => sessions.peek?.(ref),
    reread: review.rereadLastReview,
    publish: (event) => eventBroker.publishLastReviewChanged(githubChangeRef(event), event),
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
  const carryOverLanes = new Map<string, Promise<void>>();
  /** Per account, ref and head: the account generation a retryFetch was last started in. */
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
  registerAccountScoped(account, serverDisposerScope, {
    name: "carry-over",
    reset(): void {
      resetCarryOver(identities.default);
    },
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, serverDisposerScope, {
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
    eventBroker.publishReviewRecordsUpdated(githubChangeRef(ref));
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
        console.error(
          `purr: carrying review across the rewrite of ${legacyKey(ref)} failed`,
          error,
        );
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
    eventBroker.publishCheckAnnotationsUpdated(githubChangeRef(ref), {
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
          `purr: refreshing per-commit checks failed for ${legacyKey(ref)}: ${error instanceof Error ? error.message : String(error)}`,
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
          scope: serverDisposerScope,
          youLogins,
          capabilities: hostCapabilities(),
        },
        stillCurrent,
      );
      if (installed && stillCurrent())
        eventBroker.publishLastReviewChanged(githubChangeRef(ref), {
          anchor: session.lastReview?.anchor ?? null,
        });
    })().catch((error: unknown) => console.error("purr: refreshing last review failed", error));
  };

  const prefetchHead = createHeadPrefetch({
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
          scope: serverDisposerScope,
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
  registerAccountScoped(account, serverDisposerScope, {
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
            eventBroker.publishCheckAnnotationsUpdated(githubChangeRef(ref), {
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
      eventBroker.publishStatusChanged(githubChangeRef(ref));
      const entry = sessions.peekEntry(ref);
      if (entry) {
        entry.reviewPayloadStale = true;
        entry.reviewStaleGen = (entry.reviewStaleGen ?? 0) + 1;
        eventBroker.publishReviewChanged(githubChangeRef(ref));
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

  const mergeOpStore = createMergeOpStore(join(store.stateDir(), "merge-ops"), mergeOpStoreOptions);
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
    if (startedBy === undefined || startedBy.host !== account.host().host) {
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
      eventBroker.broadcast("merge-operation", view);
      // A settled own merge decides any MERGED transition the poller is holding.
      if (view.origin === "ours" && view.state !== "submitting" && view.state !== "pending") {
        poller.releaseMerged(
          refOfPrKey(view.prKey),
          view.opId,
          view.result?.mergeCommitOid ?? null,
        );
        browsePrs.clear?.();
      }
    },
    account,
    scope: serverDisposerScope,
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
    host: account.host().host,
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
    scope: serverDisposerScope,
  });
  /** The Mermaid render frame's document, built once from the web build's frame script. */
  const mermaidFrame = createMermaidFrameDocument(mermaidFrameScript);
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

  // The authenticated login, resolved at most once per process: `courtOf`
  // needs it, `BootPayload.viewer` hands it to the client for free. Cached
  // only on a NON-null answer — an unauthenticated/offline `null` is not
  // memoized, so re-authenticating (or reconnecting) mid-run is noticed by
  // the next boot/browse request rather than wedged until a restart.
  const VIEWER_LOGIN_BACKOFF_MS = 60_000;
  const viewerLoginCache = createCache<string, string | null>(
    {
      name: "viewerLogin",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: VIEWER_LOGIN_BACKOFF_MS,
      maxEntries: 1,
    },
    { account, scope: serverDisposerScope, now },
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
  // Deliberately LAZY — resolved only when a request that actually needs it
  // (`/api/boot`, `/api/prs/browse`) calls `viewerLogin()`, never kicked off
  // here at construction time. An eager `void viewerLogin()` used to fire
  // one unsolicited `gh` spawn per server start, racing every OTHER test's
  // fixture against a call its own FIFO response queue never accounted for
  // (`makeQueueNext`-style helpers pad based on calls made SO FAR; a
  // background call landing at an arbitrary later moment steals a slot
  // meant for something else, corrupting whatever gets parsed from the
  // mismatched response — this is how a PR session's OWN `number` field
  // came back `undefined` in session-building route tests that never touch
  // the viewer at all). `viewerKey` below reads whatever `viewerLoginSync`
  // holds AT THE MOMENT it's asked — "@me" until some request happens to
  // resolve it, same as search.ts's own default.

  /**
   * Recents ride a 30s single-flight cache: typing must not re-run gh. The
   * `GET /api/prs/recent` route shares THIS provider rather than calling
   * `recentPrs` again — the finder opens by firing both endpoints at once, so an
   * uncached route doubled every open's `gh repo view` + `gh pr list`.
   */
  const cachedRecents = createRecentsProvider(
    () => recentPrs(unadmittedRootGithub, hostCapabilities()),
    {
      account,
      scope: serverDisposerScope,
      sessions: () => store.listSessions(unadmittedRootGithub.account.host().host),
      budget: unadmittedRootGithub.budget,
    },
  );

  const searchPrs = createPrSearcher({
    github: unadmittedRootGithub,
    account,
    scope: serverDisposerScope,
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
    scope: serverDisposerScope,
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
    browserOf,
    identityKeyOf: (userId) => identityKey(account.host().host, userId),
  });

  // The tab strip's boot batch (`GET /api/prs/identity`): ONE gh call for every
  // open tab, one budget reservation whatever N is, with the saved review-state
  // titles as the offline floor. See src/prIdentity.ts.
  const prIdentities = createPrIdentityProvider({
    poller,
    saved: (ref) => store.savedIdentity(`${ref.owner}/${ref.repo}`, ref.number),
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
    alwaysAvailable: () => loadWellKnownBots(account.host().web),
    account,
    accountOf: (session) => ctxOf(session).account,
    scope: serverDisposerScope,
  });
  // PR artifacts (spec §5.3): shared caches of successful provider data, loaded as the serving
  // account; the page store is byte-bounded across PRs.
  const artifacts = createArtifactService({ account, scope: serverDisposerScope });
  /**
   * What an artifact route reads `change` through, and judges it against: its provider's
   * operations, the account serving it (none for a local change), and the relation context with
   * `commit` as C. C is always the displayed review's commit (spec §5.2): the scope's, or the
   * session's head, never GitHub's live head, which is only the upstream head a version can be
   * newer than.
   */
  const artifactReadOf = (change: RouteChange, commit: string) => {
    const { session } = change;
    const ctx = (upstreamHead: string | null): RelationContext => ({
      commit,
      displayedHead: resolvedHeadScope(session).right,
      sessionCommits: session.pr.commits.map((c) => c.oid),
      commitsComplete: !session.commitsPaging,
      upstreamHead,
    });
    if (review.isGitHubSession(session) && change.id.kind === "github") {
      const served = ctxOf(session);
      return {
        ops: changeOperationsOf(session, served.github, hostCapabilities()),
        account: served.account,
        ctx: ctx(poller.upstreamHead(change.id.ref)),
      };
    }
    if (review.isGitHubSession(session)) throw new Error("a GitHub session on a local change");
    return { ops: session.source.operations, account: undefined, ctx: ctx(null) };
  };
  /** The tokens HTML artifacts' frame URLs carry (`artifact-frame/:token`): purr's, never GitHub's. */
  const frameTokens = createSignedTokens(isFrameToken);
  /**
   * How content read on change `id` mints its preview tokens: bound to the change and the binding
   * incarnation it is read under (a scoped read's, as it stands; its answer is refused if that
   * moves before it is delivered). A local change has no binding: its tokens name a constant.
   */
  const previewMinter = (id: ChangeRef): ((fingerprint: string, key: string) => string) => {
    const incarnation =
      id.kind === "github" ? bindings.incarnationOf(id.ref)?.incarnation : LOCAL_FRAME_INCARNATION;
    if (incarnation === undefined) throw new BindingGoneError();
    const change = changeKey(id);
    return (fingerprint, key) => frameTokens.mint({ change, incarnation, key, fingerprint });
  };
  /**
   * Answers frame token `named` once its change and incarnation are checked: the stored version
   * as a sandboxed document, or the expired page once the store no longer holds it. Nothing is
   * asked of GitHub.
   */
  const answerArtifactFrame = (res: ServerResponse, named: FrameToken): void => {
    // Looked up in the token's own change only: another PR's version is "expired", like an
    // evicted one, and never says it exists elsewhere.
    const stored = artifacts.body(named.change, named.fingerprint);
    // An omitted body (over the served limit) is never minted a token; were one asked for, it
    // answers as gone rather than as an empty document.
    if (stored === undefined || stored.id !== named.key || stored.omittedBody !== undefined) {
      res.writeHead(410, { "content-type": "text/html; charset=utf-8", ...ARTIFACT_FRAME_HEADERS });
      res.end(ARTIFACT_FRAME_EXPIRED_HTML);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...ARTIFACT_FRAME_HEADERS });
    res.end(insertFrameHelper(stored.body));
  };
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
  const pendingReviewWaiters = new Map<string, Set<ParkedLockWaiter>>();
  const pendingReviewLocks = new Map<string, Promise<unknown>>();
  /** Per account (`Account.key()`): bumped by its reset, so a write parked across it is refused. */
  const reviewLockEpochs = new Map<string, number>();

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
    viewer.pendingDiscards.delete(legacyKey(ref));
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

  // Pre-opening before listen keeps today's behavior: a broken PR ref fails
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
  let currentInitialPr: ChangeId | null = initial ? githubId(initial) : null;
  let pendingLaunchTarget: string | null = launchTarget ?? null;
  let launchError: { target: string; message: string } | null = null;
  let pendingResolution: { generation: number; promise: Promise<PrRef | null> } | null = null;

  const startPendingResolution = (): Promise<PrRef | null> | null => {
    const curGen = account.generation();
    if (pendingResolution !== null && pendingResolution.generation === curGen) {
      return pendingResolution.promise;
    }
    if (pendingLaunchTarget === null || account.state().kind !== "signed-in") {
      return null;
    }
    const targetToResolve = pendingLaunchTarget;
    let promise!: Promise<PrRef | null>;
    promise = (async () => {
      try {
        const resolved = await resolveLaunchTarget(unadmittedRootGithub, targetToResolve, {
          origin: account.host().web,
          capabilities: hostCapabilities(),
        });
        if (account.generation() !== curGen || account.state().kind !== "signed-in") {
          return null;
        }
        if (resolved) {
          currentInitialPr = githubId(resolved);
          pendingLaunchTarget = null;
          void preOpen(currentInitialPr, async () => {
            // The pre-open holds the PR's binding until its session is opening (S4-05).
            const release = bindings.hold(resolved);
            try {
              const ctx = await bindings.resolve(
                resolved,
                undefined,
                census().severalActing ? { route: {} } : undefined,
              );
              const entry = await sessions.open(resolved, boundDepsOf(ctx));
              seedFingerprints(resolved, entry.session);
              startCarryOver(resolved, entry.session);
              return entry.session;
            } finally {
              release();
            }
          }).catch(() => {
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
        // A URL-shaped target is never echoed (it can carry credentials): the boot payload
        // names it generically.
        launchError = {
          target: isUrlShaped(targetToResolve) ? "the PR URL given" : targetToResolve,
          message,
        };
        return null;
      } finally {
        if (pendingResolution?.promise === promise) {
          pendingResolution = null;
        }
      }
    })();
    pendingResolution = { generation: curGen, promise };
    return promise;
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
          eventBroker.publishReviewChanged(githubChangeRef(ref));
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
   * A repo read in the clone `read.select` answers, of `owner/repo`: `/api/repos/:owner/:repo/<tail>`,
   * or a PR's scoped `…/repo/:owner/:repo/<tail>`. `change` keys its move and formatting caches,
   * and `producer` answers the session its line history is read for.
   */
  const serveRepoRead = async (
    res: ServerResponse,
    url: URL,
    method: string | undefined,
    body: unknown,
    read: {
      owner: string;
      repo: string;
      tail: string;
      /** The clone the read runs in; null when there is none. */
      select: () => Promise<string | null>;
      change: ChangeRef;
      producer: (dir: string) => ProducerSession;
      /**
       * The client a shallow clone's history is downloaded with, on demand; null: never
       * downloaded here (a local change's clone).
       */
      deepenWith: (() => GitHub) | null;
      /** A raw file's `Cache-Control`. */
      rawCache: string;
      /** Checks a raw file's optional `incarnation` query parameter against the live binding. */
      checkRawIncarnation?: () => void;
    },
  ): Promise<void> => {
    const {
      owner,
      repo,
      tail,
      select,
      change,
      producer,
      deepenWith,
      rawCache,
      checkRawIncarnation,
    } = read;
    // Highlighting snippets the request carries reads no clone.
    if (method === "POST" && tail === "highlight/snippets") {
      const payload = await highlightSnippetsRoute(body, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }
    const selected = await select();
    if (!selected) {
      return sendJson(res, 404, { error: `no clone found for ${owner}/${repo}` });
    }
    // Ownership and the deepen lane go by the path as selected; every read runs at
    // `repoGitDir`'s, so the git launcher classifies the clone by where it really is.
    const dir = repoGitDir(selected);
    if (
      deepen &&
      deepenWith !== null &&
      effectiveHistoryPolicy() === "on-demand" &&
      isManagedCloneDir(selected) &&
      (tail === "blame" ||
        tail === "history" ||
        tail === "line-history" ||
        tail === "line-before") &&
      (await git.cloneHistoryOf(dir)) === "shallow"
    ) {
      deepen
        .ensure(selected, `${owner}/${repo}`, { github: deepenWith() })
        .catch((error: unknown) => {
          console.error(
            `purr: starting the history download failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }

    if (method === "POST") {
      if (tail === "highlight/bulk") {
        return sendJson(res, 200, await highlightBulkSides(dir, body));
      }
      return sendJson(res, 404, { error: `unknown route: ${tail}` });
    }

    if (tail === "highlight") {
      return sendJson(res, 200, await highlightOneSide(dir, url));
    }

    if (tail === "definition") {
      const payload = await repoDefinitionRoute(dir, url, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }

    if (tail === "rabbit-hole") {
      const payload = await repoRabbitHoleRoute(dir, url, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }

    if (tail === "search") {
      // A commit searches what its commit view renders: its diff against
      // `parent` (as the commit routes take it), and its tree.
      const signal = requestSignal(res);
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const commit = await resolveCommit(dir, rev);
      if (!commit) throw new BadRequest(`unknown commit: ${rev}`);
      const response = await diffSearch.runSearch(
        await diffSearch.commitSearchSourcesFor(dir, commit, {
          ws: isWhitespaceHidden(url.searchParams.get("ws")),
          parent: url.searchParams.get("parent"),
        }),
        {
          q: url.searchParams.get("q"),
          mode: url.searchParams.get("mode"),
          ctx: url.searchParams.get("ctx"),
          path: url.searchParams.get("path"),
        },
        signal,
      );
      rememberSearchBlobs(dir, response);
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, response);
    }

    if (tail === "blob") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const payload: BlobPayload = await blobPayloadAt(dir, { owner, repo, rev, resolved, path });
      return sendJson(res, 200, payload);
    }

    if (tail === "line-before") {
      const controller = new AbortController();
      res.on("close", () => controller.abort(new Error("the request closed")));
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const line = Number(url.searchParams.get("line"));
      if (!Number.isSafeInteger(line) || line < 1) throw new BadRequest("line must be ≥ 1");
      // Only a commit has a parent to look in.
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${rev}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`not a commit: ${rev}`);
      const payload: LineBeforePayload = await lineBefore(
        {
          dir,
          deep: false,
          prCommits: new Set(),
          ignored: new Set(),
          shallowRoots: await git.shallowRoots(dir),
          signal: controller.signal,
          deadline: Date.now() + LINE_BEFORE_MS,
          correspond: correspondenceService(),
        },
        resolved,
        path,
        line,
      );
      return sendJson(res, 200, payload);
    }

    if (tail === "blame") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const isAll = url.searchParams.get("all") === "true";
      let from = 1;
      let to = 1;
      if (isAll) {
        await refuseTooLargeForView(resolved, path, dir);
        const fileLines = git.blobLineArray(await git.fileContentAt(resolved, path, dir));
        to = Math.max(1, fileLines.length);
      } else {
        const range = requireLineRange(url.searchParams.get("from"), url.searchParams.get("to"));
        from = range.from;
        to = range.to;
      }
      const ignoreRevs = requireIgnoreRevs(url.searchParams.get("ignoreRevs"));
      let blame: git.StandardBlame;
      try {
        blame = await git.standardBlame(dir, resolved, path, { from, to }, { ignoreRevs });
      } catch (error) {
        if (error instanceof git.BlameError) throw new BadRequest(error.message);
        throw error;
      }
      const historyScope = await git.cloneHistoryOf(dir);
      const payload: BlamePayload = {
        path,
        rev: resolved,
        from,
        to,
        ...blame,
        history: historyScope,
      };
      return sendJson(res, 200, payload);
    }

    if (tail === "lines") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const { from, to } = requireLineRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
      );
      const options = { rev, path, from, to };
      const payload = await linesOrRefuse(
        review
          .readBlobLines(dir, { ...options, rev: resolved })
          .then((lines) =>
            "range" in lines
              ? { ...lines.range, rev }
              : review.sliceBlobLines(lines.whole, options),
          ),
      );
      return sendJson(res, 200, payload);
    }

    if (tail === "raw") {
      checkRawIncarnation?.();
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const buf = await git.rawBlob(resolved, path, dir);
      checkRawIncarnation?.();
      if (buf === null) {
        return sendJson(res, 404, { error: `file not found at ${rev}: ${path}` });
      }
      const contentType = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
      sendUntrustedBytes(res, buf, contentType, rawCache, posix.basename(path));
      return;
    }

    if (tail === "history") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      try {
        const { commits, truncated, history } = await git.fileHistory(resolved, path, dir);
        return sendJson(res, 200, {
          path,
          commits,
          truncated,
          history,
        } satisfies HistoryPayload);
      } catch (error) {
        if (error instanceof git.HistoryError) throw new BadRequest(error.message);
        throw error;
      }
    }

    if (tail === "line-history") {
      const rawRev = requireString(url.searchParams.get("rev"), "rev");
      const rev = await resolveRev(dir, rawRev);
      if (!rev) throw new BadRequest(`unknown revision: ${rawRev}`);
      const path = requireRepoPath(url.searchParams.get("path"));
      let params: LineHistoryParams;
      try {
        params = parseLineHistoryParams(url, rev, path);
      } catch (error) {
        if (error instanceof LineHistoryParamError) throw new BadRequest(error.message);
        throw error;
      }
      try {
        return await serveLineHistory(res, producer(dir), params, {
          correspond: correspondenceService(),
        });
      } catch (error) {
        if (error instanceof git.BlameConfigError && !res.headersSent) {
          throw new BadRequest(error.message);
        }
        throw error;
      }
    }

    const commitMovesCompareMatch = /^commits\/([0-9a-f]{7,64})\/moves\/compare$/.exec(tail);
    if (commitMovesCompareMatch?.[1]) {
      const oid = commitMovesCompareMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const id = url.searchParams.get("id");
      const base = url.searchParams.get("base");
      const head = url.searchParams.get("head");
      if (!id || !base || !head) {
        throw new BadRequest("id, base, and head query parameters are required");
      }
      const { parent } = await review.commitParentFor(
        dir,
        resolved,
        url.searchParams.get("parent"),
      );
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const baseRev = parent ?? git.EMPTY_TREE_SHA;
      const payload = await moveService.getMoveComparison({
        repoDir: dir,
        baseRev,
        headRev: resolved,
        id,
        expectedBase: base,
        expectedHead: head,
        whitespaceMode,
        prRef: change,
      });
      return sendJson(res, 200, payload);
    }

    const commitMovesMatch = /^commits\/([0-9a-f]{7,64})\/moves$/.exec(tail);
    if (commitMovesMatch?.[1]) {
      const oid = commitMovesMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const { parent } = await review.commitParentFor(
        dir,
        resolved,
        url.searchParams.get("parent"),
      );
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const baseRev = parent ?? git.EMPTY_TREE_SHA;
      if (baseRev === git.EMPTY_TREE_SHA) {
        return sendJson(res, 200, {
          base: baseRev,
          head: resolved,
          moves: [],
          limited: false,
          complete: true,
          skippedFiles: 0,
          skippedPaths: [],
        } satisfies MovesResponse);
      }
      const payload = await moveService.getMoves({
        repoDir: dir,
        baseRev,
        headRev: resolved,
        whitespaceMode,
        prRef: change,
        scopeParam: `commit:${resolved}`,
      });
      return sendJson(res, 200, payload);
    }

    const commitSymbolsMatch = /^commits\/([0-9a-f]{7,64})\/symbols$/.exec(tail);
    if (commitSymbolsMatch?.[1]) {
      const oid = commitSymbolsMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = requireRepoPath(url.searchParams.get("path"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(dir, resolved, {
        path,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      rememberDiffResponses(dir, [diff]);
      const diffFile =
        diff.files.find((f) => f.path === path || f.oldPath === path || f.displayPath === path) ??
        diff.files[0];
      const payload = await buildFileSymbolsPayload(dir, {
        leftRev: diff.revs.left === git.EMPTY_TREE_SHA ? "" : diff.revs.left,
        rightRev: diff.revs.right,
        diffFile,
        path,
        whitespaceMode: ignoreWhitespace ? "hidden" : "shown",
        onFormattingComplete: () => {
          publishFormattingUpdated(change, {
            scope: `commit:${resolved}`,
            path,
          });
        },
      });
      return sendJson(res, 200, payload);
    }

    const commitDiffMatch = /^commits\/([0-9a-f]{7,64})\/diff$/.exec(tail);
    if (commitDiffMatch?.[1]) {
      const oid = commitDiffMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = url.searchParams.get("path")
        ? requireRepoPath(url.searchParams.get("path"))
        : undefined;
      const context = requireContext(url.searchParams.get("context"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(dir, resolved, {
        path,
        context,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      rememberDiffResponses(dir, [diff]);
      return sendJson(res, 200, diff);
    }

    const nextMatch = /^commits\/([0-9a-f]{7,64})\/next$/.exec(tail);
    if (nextMatch?.[1]) {
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(dir, ["rev-parse", "--verify", `${nextMatch[1]}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${nextMatch[1]}`);
      const payload: NextCommitPayload = {
        next: await review.commitAfter(dir, resolved, "HEAD"),
      };
      return sendJson(res, 200, payload);
    }

    const commitMatch = /^commits\/([0-9a-f]{7,64})$/.exec(tail);
    if (commitMatch?.[1]) {
      const oid = commitMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const detail = await review.commitDetailFor(
        dir,
        resolved,
        owner,
        repo,
        url.searchParams.get("parent"),
      );
      highlightSides.rememberSpan(dir, detail.parent ?? "", detail.oid, detail.files);
      return sendJson(res, 200, detail);
    }

    return sendJson(res, 404, { error: `unknown route: ${tail}` });
  };

  const readAndAdoptReviewPayload = async (
    entry: SessionEntry,
    ref: PrRef,
    reconcile = false,
  ): Promise<{
    payload: ReviewPayload;
    outcome: "adopted" | "offline-fallback" | "superseded";
  }> => {
    const readSeq = nextReviewRevision(githubChangeRef(ref));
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
          eventBroker.publishReviewChanged(githubChangeRef(ref));
        } else {
          entry.reviewPayloadStale = true;
          if (!reviewRefreshFailing.has(key)) {
            reviewRefreshFailing.add(key);
            if (outcome === "offline-fallback") {
              console.error(`purr: background review refresh failed for ${key}: offline fallback`);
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
            `purr: background review refresh failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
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
    if (ctx === identities.default) {
      pendingResolution = null;
      const others = openSessionsBesides(ctx);
      olderReviewsInFlight = keptFor(olderReviewsInFlight, others);
      olderReviewPagesFetched = keptFor(olderReviewPagesFetched, others);
    } else {
      for (const { entry } of openEntriesOf(ctx)) {
        olderReviewsInFlight.delete(entry.session);
        olderReviewPagesFetched.delete(entry.session);
      }
    }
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
  registerAccountScoped(account, serverDisposerScope, {
    name: "serverControllers",
    reset: () => resetControllers(identities.default),
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, serverDisposerScope, {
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
  registerAccountScoped(account, serverDisposerScope, {
    name: "mergesInFlight",
    reset: () => resetMergesInFlight(identities.default),
  });
  eachPinnedContext((ctx) =>
    registerAccountScoped(ctx.account, serverDisposerScope, {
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
      sweepConversations();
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
    eventBroker.publishAuthChanged();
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
  serverDisposerScope.add(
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
  serverDisposerScope.add(followLoginRename(identities.default));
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
      if (!stopped && identities.isLive(ctx)) publishIfIdentitiesChanged();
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
  serverDisposerScope.add(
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
      // What listens to its account goes now rather than with the server.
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
   * Applies `edit` to a copy of the change's notes and saves it: the notes are the edited ones
   * only once the save succeeded. One that fails leaves them as they were, so nothing it refused
   * is served, or saved by a later write.
   */
  const saveNotes = (session: Session, edit: (state: store.ReviewState) => void): void => {
    const { state } = session;
    const { notes, lastInteractionAt } = state;
    const staged = structuredClone(notes);
    edit({ ...state, notes: staged });
    state.notes = staged;
    try {
      review.persist(session);
    } catch (error) {
      state.notes = notes;
      state.lastInteractionAt = lastInteractionAt;
      throw error;
    }
  };

  /** The change's notes, each where it lives now. */
  const notesOf = async (
    entry: Pick<RouteChange, "session" | "commitViews">,
  ): Promise<NotesPayload> => {
    // Pure path lookup reads no coverage
    const locate = await review.noteLocator(entry.session, await entry.commitViews("shown"));
    return { snapshotId: entry.session.snapshotId, notes: locate(entry.session.state.notes) };
  };

  /**
   * A note write (`saveNotes`'s `edit`), as the change's writes run, answered with the change's
   * notes. Where they live is looked up first, inside the write, so writes apply in the order
   * they entered it: a lookup that fails saves nothing, and once the save succeeds nothing is
   * left to fail, so a saved note is never answered as a failure that a retry would save again.
   */
  const writeNotes = async (
    entry: Pick<RouteChange, "session" | "commitViews" | "write">,
    edit: (state: store.ReviewState) => void,
  ): Promise<NotesPayload> => {
    const locate = await entry.write(async () => {
      // Pure path lookup reads no coverage
      const found = await review.noteLocator(entry.session, await entry.commitViews("shown"));
      saveNotes(entry.session, edit);
      return found;
    });
    return { snapshotId: entry.session.snapshotId, notes: locate(entry.session.state.notes) };
  };

  /**
   * The note `params` name (`NOTE_ID_TAIL`) edited (`PATCH`) or removed (any other method), as
   * the change's writes run (`entry.write`, which each provider's path gives).
   */
  const noteIdRoute = async (
    method: string | undefined,
    entry: Pick<RouteChange, "session" | "commitViews" | "write">,
    params: readonly string[],
    body: unknown,
  ): Promise<NotesPayload> => {
    const id = decodeURIComponent(params[1] ?? "");
    const patch = method === "PATCH" ? asNotePatchBody(body) : null;
    return await writeNotes(entry, (state) => {
      const found =
        patch !== null ? store.updateNote(state, id, patch) !== null : store.removeNote(state, id);
      if (!found) throw new BadRequest(`no note with id ${id}`);
    });
  };

  /** A repo read of the change's own repository, in its session's clone (both methods). */
  const repoRoute: ChangeRouteEntry = {
    match: matching(REPO_TAIL),
    scopedRead: true,
    // A local change's repository is the one its id names. A GitHub PR's is where its session
    // opened, which a renamed or transferred repository moved it to: checked once it is open.
    validate: (id, params) => {
      if (id.kind === "local") scopedRepoRead(params, id.display);
    },
    // Read as the PR's identity. The repository is the one its session opened at: where the PR
    // is now, which a renamed or transferred repository moved it to, never the slug the locator
    // still names.
    github: {
      direct: async ({ req, res, url, body, params, served, checkRawIncarnation, openSession }) => {
        if (req.method === "GET" && params[3] === "raw") checkRawIncarnation();
        const { session } = await openSession();
        const [owner = "", name = ""] = session.repo.split("/");
        const read = scopedRepoRead(params, { owner, repo: name });
        const identity = served();
        return await serveRepoRead(res, url, req.method, body, {
          ...read,
          select: async () => session.dir,
          change: githubChangeRef({ owner: read.owner, repo: read.repo, number: 0 }),
          // Its line history is read for the PR's own session, as the PR route's is.
          producer: () => session,
          // Its history is downloaded as the PR's binding, never another PR's identity.
          deepenWith: () => identity.github,
          rawCache: SCOPED_BYTES_CACHE,
          checkRawIncarnation,
        });
      },
    },
    // Read by the local session's own producers, with no account.
    local: {
      read: async ({ req, res, url, id, body, params, session }) =>
        await serveRepoRead(res, url, req.method, body, {
          ...scopedRepoRead(params, id.display),
          select: async () => session.dir,
          change: id,
          producer: () => session,
          deepenWith: null,
          rawCache: IMMUTABLE_BYTES_CACHE,
        }),
    },
  };
  /** One note edited (`PATCH`) or removed (`DELETE`), as the change's writes run. */
  const noteRoute: ChangeRouteEntry = {
    match: matching(NOTE_ID_TAIL),
    github: {
      direct: async ({ req, res, ref, body, params, openSession }) => {
        const entry = await openSession();
        return sendJson(
          res,
          200,
          await noteIdRoute(req.method, githubRouteChange(entry, ref), params, body),
        );
      },
    },
    // Written in the change's lane (`laneRouteChange`), on the admitted session.
    local: {
      read: async ({ req, id, body, params, session }) =>
        await noteIdRoute(req.method, laneRouteChange(id, session), params, body),
    },
  };
  /** The tab's identity for a PR: read (`GET`), answered (`PUT`), or its remembered choice forgotten. */
  const actingRoute: ChangeRouteEntry = {
    offeredWhen: "account",
    github: {
      direct: async ({ req, res, ref, body, stamp }) => {
        let remembered: RememberOutcome = "skipped";
        if (req.method === "PUT") {
          const { userId, remember } = asActingBody(body, account.host().host);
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
          const answer = await bindings.rebind(
            ref,
            { userId },
            namedIdentityOf(req, account.host().host),
            remember,
          );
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
          await bindings.forget(ref, asForgetRememberedBody(body, account.host().host));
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
          return sendJson(res, 200, actingWithKeys(account.host().host, ref, unbound));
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
        return sendJson(res, 200, actingWithKeys(account.host().host, ref, payload));
      },
    },
  };

  /**
   * A local change's write operation outcome (`GET …/review/ops/<id>?epoch=<n>`, the id and epoch
   * from `url` and the route's `params`): from the ledger this process holds for the change, if
   * any, and what the change's files record: its provider state's receipts, a change published in
   * its place by the operation (`localStateReceipt`, answered with that change's ref,
   * `replacementRef`), and, with no ledger held, its review state's receipts. The same whether or
   * not its provider still serves it.
   */
  const localOperationStatus = async (
    change: LocalChangeAddress,
    url: URL,
    params: readonly string[],
  ): Promise<OperationStatus> => {
    const opId = decodeURIComponent(params[1] ?? "");
    const ledger = owners.getChange(change);
    const status = operationStatus<StoredLocalOutcome>(
      ledger,
      changeKey(change),
      opId,
      url.searchParams.get("epoch"),
      () => {
        const local = localStateReceipt(change.provider, change.name, change.number, opId);
        if (local?.outcome === "refused") return { status: "refused" };
        if (local?.outcome === "committed") {
          const receipt = { committed: ledger?.revision ?? 0 };
          return local.replacedBy === undefined
            ? { status: "committed", receipt }
            : { status: "committed", receipt, replacedBy: local.replacedBy };
        }
        if (ledger !== undefined) return undefined;
        const recent = store
          .loadFile(localChangeFiles(change.provider, change.name, change.number).state)
          .recentOps?.find((op) => op.id === opId)?.committed;
        return recent === undefined
          ? undefined
          : { status: "committed", receipt: { committed: recent } };
      },
    );
    if (!("replacedBy" in status)) return status;
    const { replacedBy, ...committed } = status;
    const ref = await replacementRef(change, replacedBy);
    return ref === undefined
      ? committed
      : { ...committed, receipt: { ...committed.receipt, replacedBy: ref } };
  };

  /**
   * Every route on a change, by `METHOD tail` (a pattern route's key names its captures): what
   * each needs, and how each provider's path serves it. The one table dispatch (`routeOf`) and
   * the route census (`changeRoutesOf`) read.
   */
  const changeRoutes: Readonly<Record<string, ChangeRouteEntry>> = {
    // A write operation's recorded outcome, from the change's ownership records.
    "GET review/ops/:id": {
      match: matching(OP_ID_TAIL),
      identityFree: true,
      github: {
        direct: async ({ res, url, ref, params }) => {
          const slug = `${ref.owner}/${ref.repo}`;
          return sendJson(
            res,
            200,
            operationStatus(
              owners.get(slug, ref.number),
              legacyKeyOfSlug(slug, ref.number),
              decodeURIComponent(params[1] ?? ""),
              url.searchParams.get("epoch"),
            ),
          );
        },
      },
      local: {
        unadmitted: async ({ url, id, params }) => localOperationStatus(id, url, params),
      },
      // A write whose answer was lost settles even once its change is no longer served.
      unserved: async ({ url, address, params }) => localOperationStatus(address, url, params),
    },

    // "Recover now": an ownership a write left unresolved is released and the change acquired
    // again, which recovers it. Released before the request is admitted: the write that left it
    // unresolved has answered, so nothing admitted is left for the release to wait on.
    "POST recover": {
      local: {
        before: async (id) => {
          const held = owners.getChange(id);
          if (held && localSessions.needsRecovery(held)) await owners.release(held.key);
        },
        read: async ({ session: { ledger } }) => ({
          stamp: { epoch: ledger.epoch, revision: ledger.revision },
        }),
      },
    },

    // An operation the change's provider declares (`<provider>/<name>`), run in the change's lane.
    "POST :provider/:operation": {
      match: (tail) => {
        const named = DECLARED_TAIL.exec(tail);
        return named !== null && providers.has(named[1] ?? "") ? named : null;
      },
      local: { declared: true },
    },

    // The URLs a PR's assets are read through, minted for the binding the content was read
    // under: refused once that binding has ended, so content read as one identity is never read
    // as another's. A local change's are classified only: nothing of it is read as anyone.
    "POST asset-urls": {
      scopedRead: true,
      github: {
        direct: async ({ req, res, url, ref, body, served, scopedRead }) => {
          const asked = asAssetUrlsBody(body);
          const live = served();
          if (scopedRead?.incarnation !== asked.incarnation) throw new BindingGoneError();
          const prefix = url.pathname.slice(0, -"asset-urls".length);
          const host = live.account.host().host;
          const mintUrl = (target: string): string =>
            `${prefix}asset/${assetTokens.mint({
              url: target,
              change: legacyKey(ref),
              incarnation: asked.incarnation,
            })}`;
          const urls = asked.urls.map((text) =>
            classifyAssetUrl(text, req.headers.host, (target) =>
              assetEntry(target, host) ? mintUrl(target.toString()) : null,
            ),
          );
          // Published content's held images go through GitHub's camo, when GitHub signs one for
          // exactly that href; unpublished content's are never sent to GitHub. Camo is github.com's:
          // another host's account is never asked.
          const camoHrefs = new Map<number, string>();
          if (asked.source === "published" && host === "github.com") {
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
      local: {
        unadmitted: async ({ req, body }): Promise<AssetUrlsPayload> => {
          const asked = asAssetUrlsBody(body);
          return { urls: asked.urls.map((text) => accountFreeAssetUrl(text, req.headers.host)) };
        },
      },
    },

    // An asset read through a minted URL: only for the PR and binding incarnation it names,
    // checked at entry and again right before its bytes; never stored (`no-store`), so every
    // reuse asks again.
    "GET asset/:token": {
      match: matching(ASSET_TAIL),
      scopedRead: true,
      offeredWhen: "account",
      github: {
        direct: async ({ res, ref, params, served, scopedRead, answerAsset }) => {
          const named = assetTokens.redeem(params[1] ?? "");
          if (named === null || named.change !== legacyKey(ref)) {
            return sendJson(res, 404, { error: "no such asset" });
          }
          if (scopedRead?.incarnation !== named.incarnation) throw new BindingGoneError();
          return await answerAsset(new URL(named.url), served().account, SCOPED_BYTES_CACHE);
        },
      },
    },

    // An HTML artifact's frame document, through a token its content read minted: only for the
    // change and binding incarnation it names, and only while the store holds its version.
    "GET artifact-frame/:token": {
      needs: ["artifacts"],
      match: matching(ARTIFACT_FRAME_TAIL),
      scopedRead: true,
      offeredWhen: "account",
      github: {
        direct: async ({ res, ref, params, scopedRead }) => {
          const named = frameTokens.redeem(params[1] ?? "");
          if (named === null || named.change !== legacyKey(ref)) {
            return sendJson(res, 404, { error: "no such artifact preview" });
          }
          if (scopedRead?.incarnation !== named.incarnation) throw new BindingGoneError();
          answerArtifactFrame(res, named);
        },
      },
      local: {
        read: async ({ res, id, params }) => {
          const named = frameTokens.redeem(params[1] ?? "");
          if (
            named === null ||
            named.change !== changeKey(id) ||
            named.incarnation !== LOCAL_FRAME_INCARNATION
          ) {
            return sendJson(res, 404, { error: "no such artifact preview" });
          }
          answerArtifactFrame(res, named);
        },
      },
    },

    // A repo read of the change's own repository, in its session's clone.
    "GET repo/:owner/:repo/*": repoRoute,
    "POST repo/:owner/:repo/*": repoRoute,

    // A hovercard read as the PR's identity: never another's, and never once its binding ended.
    "GET user/:login": {
      match: matching(USER_TAIL),
      needs: ["people"],
      scopedRead: true,
      github: {
        direct: async ({ res, params, served }) => {
          const login = loginOfSegment(params[1] ?? "");
          const profile = await profileReadAs(served())(login);
          const { status, body: answer } = profileAnswer(login, profile);
          return sendJson(res, status, answer);
        },
      },
    },

    "PATCH notes/:id": noteRoute,
    "DELETE notes/:id": noteRoute,

    "GET line-history": {
      scopedRead: true,
      github: {
        direct: async ({ res, url, ref, body, openSession, snapshot }) =>
          await lineHistoryRoute(
            res,
            url,
            body,
            githubChangeRef(ref),
            githubRouteChange(await openSession(), ref),
            snapshot,
          ),
      },
      local: {
        read: async ({ res, url, id, session, snapshot }) =>
          await lineHistoryRoute(res, url, null, id, laneRouteChange(id, session), snapshot),
      },
    },

    "GET ai/conversations": aiRoute((owner) => ({ conversations: conversations.list(owner) })),
    "POST ai/conversations": {
      scopedRead: true,
      github: {
        direct: async (request) => {
          const { res, url, ref, body, snapshot, openSession } = request;
          const owner = admitConversation(request);
          const session = async (): Promise<Session> => (await openSession()).session;
          const id = githubChangeRef(ref);
          answerRoute(res, await startConversation(owner, id, url, body, snapshot, session));
        },
      },
      local: {
        read: async ({ url, id, body, snapshot, session }) =>
          await startConversation(
            localConversationOwner(id),
            id,
            url,
            body,
            snapshot,
            async () => session,
          ),
      },
    },
    "GET ai/conversations/:id": {
      match: matching(AI_TAIL),
      ...aiRoute((owner, { params: [, id = ""] }) => conversations.read(owner, id)),
    },
    "DELETE ai/conversations/:id": {
      match: matching(AI_TAIL),
      ...aiRoute((owner, { params: [, id = ""] }) => conversations.remove(owner, id)),
    },
    "POST ai/conversations/:id/turns": {
      match: matching(AI_TURNS_TAIL),
      ...aiRoute((owner, { params: [, id = ""], body }) =>
        conversations.reply(owner, id, replyBodyOf(body)),
      ),
    },
    "POST ai/conversations/:id/turns/:turn/stop": {
      match: matching(AI_STOP_TAIL),
      ...aiRoute((owner, { params: [, id = "", turn = ""] }) =>
        conversations.stop(owner, id, turn),
      ),
    },
    "GET ai/conversations/:id/turns/:turn/stream": {
      match: matching(AI_STREAM_TAIL),
      ...aiRoute((owner, { params: [, id = "", turn = ""], res, url }) =>
        streamTurn(res, url, conversations, owner, id, turn),
      ),
    },

    // A file's bytes at a commit, read as the PR's binding. A change that needs no account reads
    // them through its repo route.
    "GET raw": {
      scopedRead: true,
      offeredWhen: "account",
      github: {
        direct: async ({ res, url, ref, body, checkRawIncarnation, openSession, snapshot }) => {
          checkRawIncarnation();
          const entry = await openSession();
          // The session serving the PR once its bytes are read, or as its read failed.
          const serving = (): string | undefined => sessions.peekEntry(ref)?.session?.snapshotId;
          requireSnapshot(snapshot, () => entry.session.snapshotId);
          try {
            const path = requireRepoPath(url.searchParams.get("path"));
            await prepareScopes(githubChangeRef(ref), entry.session, url, body, "GET raw");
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
    },

    // The tab's identity: no session, no clone, no GitHub request beyond loading a newly pinned
    // account's credential (spec §8.2). `PUT` answers (and may remember the answer for the repo
    // or owner, spec §7); `DELETE …/acting/remembered` forgets the remembered choice. Neither is
    // a PR write: nothing posts to GitHub.
    "GET acting": actingRoute,
    "PUT acting": actingRoute,
    "DELETE acting/remembered": actingRoute,

    // An attachment is a PR write (spec §8.3): admitted as the PR's identity, at its revision,
    // and uploaded through its client. It needs no session, only the PR's repo. Not held by a
    // re-route notice: the asset shows only once a comment embedding it posts (and that write
    // asks), the identities are one person, and an upload needs only access to the repo.
    "POST attachments": {
      needs: ["attachments"],
      lease: true,
      github: {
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
    },

    // The merge read and its acknowledgement need no session or clone: a persisted merge must
    // reach the box even when GitHub (and so a session open) is unavailable (async-merge spec
    // §3.6).
    "GET merge": {
      needs: ["merge"],
      github: {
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
    },

    "GET merge/operations": {
      needs: ["merge"],
      github: {
        direct: async ({ res, ref }) => sendJson(res, 200, await mergeService.operations(ref)),
      },
    },

    "POST merge/ack": {
      needs: ["merge"],
      github: {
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
    },

    "GET session": {
      local: { read: async ({ session, mode }) => localSessionPayload(session, mode) },
      github: {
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
    },

    "GET commit-checks": {
      needs: ["commitChecks"],
      github: {
        session: async (entry): Promise<CommitChecksPayload> =>
          review.commitChecksPayload(entry.session, ctxOf(entry.session).account.generation()),
      },
    },

    "GET diff": changeRoute(async ({ session }, url, body, scopes) => {
      const diff = await review.diffFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        path: url.searchParams.get("path")
          ? requireRepoPath(url.searchParams.get("path"))
          : undefined,
        context: requireContext(url.searchParams.get("context")),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      });
      rememberDiffResponses(session.dir, [diff], session);
      return diff;
    }),

    "GET patch": changeRoute(async ({ session }, url, body, scopes): Promise<PatchPayload> => {
      const path = requireRepoPath(url.searchParams.get("path"));
      return await review.patchFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        path,
      });
    }),

    // Every file's change regions and line lengths for a scope: the folder
    // view's estimate of how tall never-rendered sections render.
    "GET shape": changeRoute(({ session }, url, body, scopes): Promise<DiffShapePayload> =>
      review.shapeFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      }),
    ),

    // Many files' diffs in one request (the idle prefetch's batch): for each
    // path exactly what GET diff?path= answers, from one git diff.
    "POST diff/bulk": changeRoute(async (entry, url, body, scopes): Promise<DiffBulkPayload> => {
      if (!isRecord(body)) throw new BadRequest("expected { paths, context }");
      const paths = requireStringArray(body.paths, "paths").map((p) => requireRepoPath(p, "paths"));
      if (paths.length > MAX_DIFF_BULK_PATHS) {
        throw new BadRequest(`at most ${MAX_DIFF_BULK_PATHS} paths per request`);
      }
      for (const path of paths) await requireKnownPath(entry, path);
      if (body.context !== undefined && typeof body.context !== "number") {
        throw new BadRequest("context must be a non-negative integer");
      }
      const context = requireContext(body.context === undefined ? null : String(body.context));
      const diffs = await review.diffsFor(entry.session, {
        scope: scopeFor(entry.session, scopes, "body.commit"),
        paths,
        context,
        ignoreWhitespace: body.ws === "hide",
      });
      rememberDiffResponses(entry.session.dir, diffs, entry.session);
      return { diffs };
    }),

    "GET moves": changeRoute(async ({ session, id }, url, body, scopes): Promise<MovesResponse> => {
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const { left: base, right: head } = scopeFor(session, scopes, "query.commit");
      return await moveService.getMoves({
        repoDir: session.dir,
        baseRev: base,
        headRev: head,
        whitespaceMode,
        // The service cannot infer this: it sees a directory, not a pull request. Without
        // it the published event carries number 0, which no client will ever match.
        prRef: id,
        // The client's own spelling: it matches abbreviated since events by it.
        scopeParam: scopes.raw["query.commit"] ?? "head",
      });
    }),

    "GET moves/compare": changeRoute(
      async ({ session, id: change }, url, body, scopes): Promise<MoveComparisonResponse> => {
        const id = url.searchParams.get("id");
        const base = url.searchParams.get("base");
        const head = url.searchParams.get("head");
        if (!id || !base || !head) {
          throw new BadRequest("id, base, and head query parameters are required");
        }
        const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
        const { left: baseRev, right: headRev } = scopeFor(session, scopes, "query.commit");
        return await moveService.getMoveComparison({
          repoDir: session.dir,
          baseRev,
          headRev,
          id,
          expectedBase: base,
          expectedHead: head,
          whitespaceMode,
          // The change's own moves, in its cache namespace, published under its own id.
          prRef: change,
          scopeParam: scopes.raw["query.commit"] ?? "head",
        });
      },
    ),

    "GET moves/since-review": changeRoute(({ session }): Promise<MovedSinceReviewPayload> =>
      movedSinceReview(session, moveService),
    ),

    "GET moves/since-review/compare": changeRoute(
      async ({ session }, url): Promise<MoveComparisonResponse> => {
        const id = url.searchParams.get("id");
        if (!id) {
          throw new BadRequest("id query parameter is required");
        }
        const payload = await movedSinceReview(session, moveService);
        const witness = payload.moves.find((m) => m.id === id);
        if (!witness) {
          throw new NotFound(`witness not found: ${id}`);
        }
        const cached = await moveService.peek({
          repoDir: session.dir,
          baseRev: witness.reviewedAt,
          headRev: witness.comparison.head,
          prRef: review.eventChangeOf(session),
        });
        if (!cached) {
          throw new MoveComparisonPendingError();
        }
        const move = cached.moves.find(
          (m) =>
            createHash("sha256")
              .update(`${witness.reviewedAt}\0${witness.comparison.head}\0${m.id}`)
              .digest("hex") === id,
        );
        if (!move) {
          throw new NotFound(`move not found for witness: ${id}`);
        }
        if (
          move.kind !== "exact" ||
          move.groupId !== undefined ||
          move.source.startColumn !== undefined ||
          move.source.endColumn !== undefined ||
          move.target.startColumn !== undefined ||
          move.target.endColumn !== undefined
        ) {
          throw new NotFound(`move is no longer eligible: ${id}`);
        }
        return await moveService.buildMoveComparison({
          repoDir: session.dir,
          baseRev: witness.reviewedAt,
          headRev: witness.comparison.head,
          move,
        });
      },
    ),

    // One route for both multi-commit scopes: `?from=&to=` is the rail's
    // commit span (`from^..to`), `?since=` the last-review anchor
    // (`since..head`, exclusive) — same payload, same client-side cache.
    "GET range": changeRoute(async (entry, url, body, scopes): Promise<RangeViewPayload> => {
      const mode = currentWhitespaceMode();
      let currentScopes = scopes;
      let preparedSession = entry.session;
      for (let attempt = 0; attempt < 3; attempt++) {
        const resolved =
          currentScopes.resolved["query.since"] ?? currentScopes.resolved["query.from+to"];
        if (!resolved) throw new BadRequest("from and to are required");
        const scope = resolved.scope;
        await marks.prepareUntilStable(preparedSession, () =>
          marks.prefetchLineMaps(preparedSession, [resolved], [], mode),
        );
        try {
          const { value, stamp } = await entry.session.ledger.read(async (s) => {
            const collector = createReadCollector();
            return withReadCollector(collector, async () => {
              const r = await resolvedScope(s, scope);
              const view = await review.rangeView(s, r, mode);
              const identity = await identityOf(s, scope);
              return {
                ...view,
                identity,
                complete: !collector.incomplete,
              };
            });
          });
          return { ...value, stamp };
        } catch (error) {
          if (
            error instanceof ScopeNotResolvedError &&
            entry.session.ledger.session !== preparedSession
          ) {
            preparedSession = entry.session.ledger.session;
            currentScopes = await prepareScopes(entry.id, preparedSession, url, body, "GET range");
            continue;
          }
          throw error;
        }
      }
      throw new Error("retry limit reached");
    }),

    "GET blame": changeRoute(async (entry, url): Promise<BlamePayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      ensureHistoryOnDemand(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const isAll = url.searchParams.get("all") === "true";
      let from: number;
      let to: number;
      if (isAll) {
        await refuseTooLargeForView(rev, path, entry.session.dir);
        const fileLines = git.blobLineArray(await git.fileContentAt(rev, path, entry.session.dir));
        from = 1;
        to = Math.max(1, fileLines.length);
      } else {
        const range = requireLineRange(url.searchParams.get("from"), url.searchParams.get("to"));
        from = range.from;
        to = range.to;
      }
      const ignoreRevs = requireIgnoreRevs(url.searchParams.get("ignoreRevs"));
      try {
        return await review.blameFor(entry.session, { path, rev, from, to, ignoreRevs });
      } catch (error) {
        if (error instanceof git.BlameError) throw new BadRequest(error.message);
        throw error;
      }
    }),

    // How one blob's line numbers map onto another's — what the client uses
    // to place a review thread (anchored to a line of a specific blob) onto a
    // diff whose sides are OTHER blobs (a commit scope, a range, a since
    // scope, or head for an outdated thread). Both revs are validated like
    // blame's: a thread's `originalCommit` that a force-push removed from the
    // PR is rejected here, and the client treats that thread as unplaceable
    // rather than guessing.
    "GET linemap": changeRoute(async (entry, url): Promise<LineMapPayload> =>
      review.lineMapFor(entry.session, {
        fromRev: await requireKnownRev(entry.session, url.searchParams.get("from")),
        fromPath: await requireKnownPath(entry, url.searchParams.get("fromPath")),
        toRev: await requireKnownRev(entry.session, url.searchParams.get("to")),
        toPath: await requireKnownPath(entry, url.searchParams.get("toPath")),
      }),
    ),

    // A slice of one blob's lines — the synthetic context rows the diff pane
    // splices in around a review thread whose placed line the context setting
    // (or `-w`) left out of the rendered hunks. Same validation as blame's:
    // a PR rev (or `<oid>^`), a PR path, a bounded 1-based range.
    "GET lines": changeRoute(async (entry, url): Promise<BlobLinesPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const { from, to } = requireLineRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
      );
      return linesOrRefuse(review.blobLinesFor(entry.session, { rev, path, from, to }));
    }),

    // One blob's syntax highlighting, whole-file and per line (see
    // src/highlightService.ts). Accepts any revision the repository resolves
    // and any repo-relative path, like `GET blob`. Generated, binary,
    // unsupported and oversized files answer `lines: null`.
    "GET highlight": changeRoute((entry, url): Promise<HighlightPayload> =>
      highlightOneSide(entry.session.dir, url, entry.session),
    ),

    // Many sides in one request (the idle prefetch's batch), validated as the
    // GET validates one.
    "POST highlight/bulk": changeRoute((entry, _url, body): Promise<HighlightBulkPayload> =>
      highlightBulkSides(entry.session.dir, body, entry.session),
    ),

    // Markdown code fences highlighted through the worker pool.
    "POST highlight/snippets": {
      // Served on GitHub's path with no session: nothing of the PR is read.
      github: {
        direct: async ({ res, body }) => {
          const payload = await highlightSnippetsRoute(body, requestSignal(res));
          if (res.headersSent || res.writableEnded) return;
          return sendJson(res, 200, payload);
        },
      },
      local: {
        change: (_entry, _url, body, _scopes, opts): Promise<HighlightSnippetsPayload> =>
          highlightSnippetsRoute(body, opts?.signal),
      },
    },

    "GET symbols": changeRoute(async (entry, url, _body, scopes): Promise<FileSymbolsPayload> => {
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const path = requireRepoPath(url.searchParams.get("path"));
      const resolved = scopeFor(entry.session, scopes, "query.commit");
      rememberSessionShapes(entry.session);
      const scopeFiles = await marks
        .scopeDiffFiles(
          entry.session,
          { base: resolved.left, head: resolved.right },
          whitespaceMode,
        )
        .catch(() => []);
      const diffFile = review.buildRenameLookup(scopeFiles).get(path);
      if (diffFile) {
        rememberDiffResponses(
          entry.session.dir,
          [
            {
              revs: { left: resolved.left, right: resolved.right },
              files: [diffFile],
              whitespaceOnly: false,
            },
          ],
          entry.session,
        );
      }
      const scopeParam = scopes.raw["query.commit"] ?? "head";
      return buildFileSymbolsPayload(entry.session.dir, {
        leftRev: resolved.left === git.EMPTY_TREE_SHA ? "" : resolved.left,
        rightRev: resolved.right,
        diffFile,
        path,
        whitespaceMode,
        knownRevs: knownHighlightRevs(entry.session),
        onFormattingComplete: (formattingRuns) => {
          if (formattingRuns.length === 0) return;
          publishFormattingUpdated(entry.id, {
            scope: scopeParam,
            path,
          });
        },
      });
    }),

    // Definition candidates for the identifier at (commit, path, line, column) (§4).
    "GET definition": changeRoute((entry, url, _body, scopes, opts): Promise<DefinitionPayload> =>
      definitionRoute(entry.session, url, scopes, opts?.signal),
    ),

    // Down the Rabbit Hole value-flow trace at (commit, path, line, column).
    "GET rabbit-hole": changeRoute((entry, url, _body, scopes, opts): Promise<RabbitHolePayload> =>
      rabbitHoleRoute(entry.session, url, scopes, opts?.signal),
    ),

    "GET history": changeRoute(async (entry, url): Promise<HistoryPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      ensureHistoryOnDemand(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      try {
        return await review.historyFor(entry.session, path, rev);
      } catch (error) {
        if (error instanceof git.HistoryError) throw new BadRequest(error.message);
        throw error;
      }
    }),

    "GET blob": changeRoute(async (entry, url): Promise<BlobPayload> => {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(entry.session.dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      return blobPayloadAt(entry.session.dir, {
        owner: entry.display.owner,
        repo: entry.display.repo,
        rev,
        resolved,
        path,
      });
    }),

    "GET commit": changeRoute(async (entry, url): Promise<CommitDetailPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const detail = await review.commitDetailFor(
        entry.session.dir,
        resolved,
        entry.display.owner,
        entry.display.repo,
        url.searchParams.get("parent"),
      );
      highlightSides.rememberSpan(entry.session.dir, detail.parent ?? "", detail.oid, detail.files);
      return detail;
    }),

    "GET commit/next": changeRoute(async (entry, url): Promise<NextCommitPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      // Toward the PR's head.
      return { next: await review.commitAfter(entry.session.dir, resolved, entry.session.head) };
    }),

    "GET commit/diff": changeRoute(async (entry, url): Promise<DiffResponse> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = url.searchParams.get("path")
        ? requireRepoPath(url.searchParams.get("path"))
        : undefined;
      const context = requireContext(url.searchParams.get("context"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(entry.session.dir, resolved, {
        path,
        context,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      rememberDiffResponses(entry.session.dir, [diff], entry.session);
      return diff;
    }),

    "GET search": changeRoute(
      async ({ session }, url, body, scopes, opts): Promise<SearchResponse> => {
        const response = await diffSearch.runSearch(
          diffSearch.searchSourcesFor(
            session,
            scopeFor(session, scopes, "query.scope"),
            isWhitespaceHidden(url.searchParams.get("ws")),
          ),
          {
            q: url.searchParams.get("q"),
            mode: url.searchParams.get("mode"),
            ctx: url.searchParams.get("ctx"),
            path: url.searchParams.get("path"),
          },
          opts?.signal,
        );
        rememberSearchBlobs(session.dir, response);
        return response;
      },
    ),

    "POST reviewed": {
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { path, commit, reviewed, expectedHead, mode } = asReviewedBody(body);
          const { response, committed } = await prefetchedReviewWrite(
            session,
            {
              scope: commit ?? HEAD_SCOPE,
              expectedHead,
              changes: [],
              files: [{ path, reviewed }],
              mode,
            },
            () => localSessions.fresh(session.change),
          );
          return { answer: reviewedAnswer(response, path, false), receipt: { committed } };
        },
      },
    },

    "POST reviewed/bulk": {
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { paths, commit, reviewed, expectedHead, mode } = asReviewedBulkBody(body);
          const { response, committed } = await prefetchedReviewWrite(
            session,
            {
              scope: commit ?? HEAD_SCOPE,
              expectedHead,
              changes: [],
              files: paths.map((path) => ({ path, reviewed })),
              mode,
            },
            () => localSessions.fresh(session.change),
          );
          return { answer: reviewedBulkAnswer(response, false), receipt: { committed } };
        },
      },
    },

    "POST review/undo": {
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { transactionId, mode } = asUndoBody(body);
          const { headChanges: _headChanges, ...outcome } = await undoReviewWrite(
            session,
            transactionId,
            mode,
            () => localSessions.fresh(session.change),
          );
          const answer: UndoResult = outcome;
          return { answer, receipt: { committed: outcome.committed } };
        },
      },
    },

    "GET sync-status": {
      needs: ["reviewedFiles"],
      github: {
        session: (entry, ref): SyncStatusPayload =>
          servedAs(entry.session).dispatch.viewedSync.syncStatus(legacyKey(ref)),
      },
    },

    "GET review": {
      local: {
        read: ({ id, session }) => fromProvider(id.provider, () => localReviewPayload(session)),
      },
      github: {
        session: async (entry, ref, url) => {
          const force = url.searchParams.get("refresh") === "1";
          if (entry.reviewPayload && !force) {
            if (entry.reviewPayloadStale) {
              triggerBackgroundReviewRefresh(entry, ref);
            }
            const key = prKey(entry.session);
            const reconciled = reconcilePendingComments(
              entry.reviewPayload,
              key,
              undefined,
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
    },

    "POST review/comments": {
      bodyNeeds: COMMENT_BODY_NEEDS,
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const comment = asReviewCommentBody(body);
          const ops = session.source.operations;
          // The change's lane serializes its writes: its pending review needs no lock of its own.
          // The head the comment lands on is the change's as it stands once the comment's turn
          // comes, an operation queued ahead of it included (`fresh`).
          await localSessions.write(
            session,
            async (live) => {
              const { mode, anchorCommit, input } = await preparedComment(live, comment);
              if (mode === "single") {
                await postSingleComment(() => ops.postComment(anchorCommit ?? live.pr.head, input));
              } else {
                const at =
                  anchorCommit !== null && input.subjectType === "LINE" ? anchorCommit : null;
                // Joining an existing review at an earlier commit takes single lines only; starting
                // one there takes ranges too.
                if (at !== null && (await ops.pendingReview()) !== null) {
                  requireJoinableAtCommit(input);
                }
                // Starting the review when there is none and adding the comment: one provider write.
                await session.source.reviewWrites.addComment(input, at);
              }
            },
            { fresh: true },
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "PATCH review/comments": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { id, body: text, base } = asCommentEditBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            await refuseStaleComment(ops, "review-comment", id, base);
            await ops.editComment(id, text);
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "DELETE review/comments": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { id } = asCommentDeleteBody(body);
          await localSessions.write(session, () => session.source.operations.deleteComment(id));
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/replies": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { threadId, body: text } = asThreadReplyBody(body);
          await localSessions.write(session, () => session.source.operations.reply(threadId, text));
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/resolve": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { threadId } = asThreadBody(body);
          await localSessions.write(session, () =>
            session.source.operations.resolveThread(threadId),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/unresolve": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { threadId } = asThreadBody(body);
          await localSessions.write(session, () =>
            session.source.operations.unresolveThread(threadId),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/reactions": {
      needs: ["reactions"],
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { subjectId, content, remove } = asReactionBody(body);
          await localSessions.write(session, () =>
            session.source.operations.react(subjectId, content, !remove),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/body": {
      needs: ["batchedReview"],
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const text = asReviewBodyBody(body).body ?? "";
          await localSessions.write(session, async () => {
            try {
              await session.source.reviewWrites.setPendingBody(text);
            } catch (error) {
              // Persistence here is best-effort: the submit route passes the body along anyway.
              if (!(error instanceof ReviewBodyRefusedError)) throw error;
            }
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/submit": {
      needs: ["batchedReview"],
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { event, body: text } = asSubmitBody(body);
          const ops = session.source.operations;
          // The change made current first (`fresh`): a session that cannot be refuses the submit
          // before anything is posted, and the anchor below moves on the session served now.
          const { result, ack } = await localSessions.write(
            session,
            async (live) => {
              const blocked = eventBlockedReason(
                await ops.viewer(),
                live.pr.author?.login,
                event,
                live.pr.author?.isBot,
              );
              if (blocked !== null) throw new BadRequest(blocked);
              // Submitting with no pending review (a plain Approve) still goes through one: one
              // provider write either way.
              const submitted = await session.source.reviewWrites
                .submitPending(event, text)
                .catch((error: unknown) => {
                  if (error instanceof EmptyReviewError) throw new BadRequest(error.message);
                  throw error;
                });
              const at = localAck(session);
              // The review just submitted is the viewer's last one now: the anchor moves with it.
              await afterLocalCommit(session, async () => {
                if (await review.rereadLastReview(live)) {
                  eventBroker.publishLastReviewChanged(live.change, {
                    anchor: live.lastReview?.anchor ?? null,
                  });
                }
              });
              return { result: submitted, ack: at };
            },
            { fresh: true },
          );
          // Other tabs of the change read it again.
          eventBroker.publishReviewChanged(session.change);
          const receipt = {
            committed: session.ledger.revision,
            ack: { epoch: processEpoch, revision: ack },
          };
          const answer: SubmitResult = {
            state: result.state,
            ...(result.url === undefined ? {} : { url: result.url }),
            receipt,
          };
          return { answer, receipt };
        },
      },
    },

    "DELETE review": {
      needs: ["batchedReview"],
      mutation: "github",
      write: true,
      github: {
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
            recordPendingDiscard(
              prKey(session),
              undefined,
              servedAs(session).dispatch.pendingDiscards,
            );
            return acknowledgeAndReadReview(entry, ref, lease!, true);
          }),
      },
      local: {
        write: async (session) => {
          await localSessions.write(session, () => session.source.reviewWrites.discardPending());
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/conversation": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { body: text } = asConversationBody(body);
          await localSessions.write(session, () =>
            session.source.operations.postConversationComment(text),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "PATCH review/conversation": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { id, body: text, base } = asCommentEditBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            await refuseStaleComment(ops, "conversation", id, base);
            await ops.editConversationComment(id, text);
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "DELETE review/conversation": {
      mutation: "github",
      write: true,
      github: {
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
      local: {
        write: async (session, body) => {
          const { id } = asCommentDeleteBody(body);
          await localSessions.write(session, () =>
            session.source.operations.deleteConversationComment(id),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "PATCH review/reviews": {
      needs: ["reviewEdits"],
      mutation: "github",
      write: true,
      github: {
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
    },

    "POST outbox/adopt": {
      mutation: "github",
      write: true,
      offeredWhen: "connected",
      github: {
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
            void runReplayFor(ctxOf(entry.session));
            return answerOutboxWrite(entry, ref, acknowledgeOutboxChange(entry, ref, true));
          }),
      },
    },

    // Settled at the durable removal, by its own disposition: committed, never queued, whatever
    // the review read after it answers. The read is best-effort, the outbox merged offline.
    // The batch is one removal: checked whole first, so a refusal removes nothing, and persisted
    // once, so its answer, a repeat send and its lookup carry the one receipt it recorded.
    "POST outbox/discard": {
      mutation: "purr",
      write: true,
      offeredWhen: "connected",
      github: {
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
    },

    "POST outbox/requeue": {
      mutation: "github",
      write: true,
      offeredWhen: "connected",
      github: {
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
            void runReplayFor(ctxOf(entry.session), {
              repo: entry.session.repo,
              number: entry.session.pr.number,
            });
            return answerOutboxWrite(entry, ref, acknowledgeOutboxChange(entry, ref, true));
          }),
      },
    },

    "GET review/description": {
      local: {
        read: async ({ id, session }): Promise<DescriptionPayload> => {
          const { epoch, revision } = session.ledger;
          const text = await fromProvider(id.provider, () =>
            session.source.operations.description(),
          );
          return { body: text, stamp: { epoch, revision } };
        },
      },
      github: {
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
    },

    // The conflict check is best-effort: reading the current body and writing
    // the new one are separate GitHub requests, so an edit landing between
    // them (or two purr windows saving concurrently from the same base) can
    // still be overwritten. The check protects against an editor that started
    // from a stale body.
    "PATCH review/description": {
      mutation: "github",
      write: true,
      github: {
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
      // An edit made from a description that has changed since is refused with the current one,
      // as GitHub's is: checked in the change's lane, so no write of its own lands in between.
      local: {
        write: async (session, body) => {
          const { body: text, base } = asDescriptionBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            const current = await ops.description();
            if (
              base !== undefined &&
              normalizeLineEndings(current) !== normalizeLineEndings(base)
            ) {
              const { epoch, revision } = session.ledger;
              throw new DescriptionConflictError(current, { epoch, revision });
            }
            await ops.setDescription(text);
            await readBack(session.change);
          });
          eventBroker.publishReviewChanged(session.change);
          const stamp = { epoch: session.ledger.epoch, revision: session.ledger.revision };
          const answer: DescriptionPatchResult = { ok: true, body: text, stamp };
          return { answer, receipt: { committed: stamp.revision } };
        },
      },
    },

    "POST refresh": {
      // A refresh reads the change again through its provider, in its lane behind its writes,
      // and answers the session it rebuilt, as GitHub's refresh does. Once a release of the
      // ownership it was admitted on begins, its answer is refused (`NotOwnerError`), never served
      // by acquiring the change again.
      local: {
        read: async ({ id, session, mode }) => {
          await fromProvider(id.provider, () =>
            localSessions.write(session, () => localSessions.refresh(id)),
          );
          // Released while it read: the rebuilt session was never installed, and there is no other.
          if (session.ledger.closing) throw new NotOwnerError(changeKey(id));
          // Every window of the change learns it is served from another snapshot now.
          eventBroker.publishSnapshotChanged(id, { snapshotId: session.ledger.session.snapshotId });
          eventBroker.publishReviewChanged(id);
          return localSessionPayload(session, mode);
        },
      },
      github: {
        session: async (entry, ref, _url, _body, _scopes, _op, _req, _gh, _lease, opts) => {
          const mode = currentWhitespaceMode();
          if (!opts?.served) throw new AccountChangedError("account changed");
          const refreshed = opts.rebuilt ? entry : await rebuildForRefresh(ref, opts.served);
          eventBroker.publishSnapshotChanged(githubChangeRef(ref), {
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
          // identity record stale so the follow-up `GET /api/prs/identity` fetches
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
              (m) =>
                s === refreshed.session ? refreshed.commitViews(m) : review.commitViews(s, m),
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
    },

    "GET status": {
      offeredWhen: "polled",
      github: {
        session: async (entry, ref): Promise<PrStatusPayload> => {
          // The first answer after an open waits on the poller's first check: the
          // session (and so the baseline) may be a snapshot restored from disk.
          await poller.settled(ref);
          return poller.status(ref);
        },
      },
    },

    /**
     * The header's CI-checks chip and reviewer strip, refreshed by the SAME
     * poll loop `GET status` reads from — never a second poller. Served
     * from the poller's last observation (empty rollup/no reviewers for an
     * untracked ref), so this never itself makes a `gh` call.
     */
    "GET checks": {
      local: {
        read: async ({ session }) =>
          checksAnswer(session.ledger.session, sessionChecks(session.ledger.session)),
      },
      github: {
        session: (entry, ref): PrChecksPayload => checksOf(entry.session, ref),
      },
    },

    /**
     * CI check annotations as evidence for a view (scope).
     * Served from memory while the completed-checks fingerprint is unchanged;
     * fetches from GitHub via GraphQL when completed runs change.
     */
    "GET annotations": {
      needs: ["ciAnnotations"],
      github: {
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
                eventBroker.publishCheckAnnotationsUpdated(githubChangeRef(ref), {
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
    },

    /**
     * Package manifest and lockfile changes for a scope.
     */
    "GET dependencies": changeRoute(
      async ({ session }, _url, _body, scopes): Promise<DependencyChangesPayload> => {
        const scope = scopes.raw["query.scope"] ?? "head";
        const r = scopeFor(session, scopes, "query.scope");
        const pairKey = `${r.left}..${r.right}`;

        const ownerScope = review.sessionScopeOf(session);
        const cache = dependenciesCacheOf(ownerScope);
        const answer = await cache.get(session, pairKey, async () => {
          const payload = await dependencyChanges({
            dir: session.dir,
            left: r.left,
            right: r.right,
            conflicted: r.conflicted,
            scope,
            view: resolutionOf(r),
            owner: splitOwnerRepo(session.repo).owner,
            ownerScope,
          });
          return { kind: "ok", value: { items: payload.items, notes: payload.notes } };
        });
        const { items, notes } = answer.value;
        return {
          scope,
          view: resolutionOf(r),
          items,
          notes,
        };
      },
    ),

    /**
     * The scope's artifacts (spec §5.3): C's versions joined with each one's newest. C is the
     * scope's commit (its `to` for a range; the session's head for `All changes`).
     */
    "GET artifacts": {
      needs: ["artifacts"],
      ...changeRoute(async (change, _url, _body, scopes): Promise<ArtifactsPayload> => {
        const C = scopeFor(change.session, scopes, "query.scope").right;
        const read = artifactReadOf(change, C);
        return await artifacts.scoped(read.ops, changeKey(change.id), read.ctx, read.account);
      }),
    },

    /** Discovery: each artifact's newest version, judged against the displayed head. */
    "GET artifacts/newest": {
      needs: ["artifacts"],
      ...changeRoute(async (change): Promise<ArtifactsPayload> => {
        const read = artifactReadOf(change, resolvedHeadScope(change.session).right);
        return await artifacts.newest(read.ops, changeKey(change.id), read.ctx, read.account);
      }),
    },

    /** One exact version's content, by its fingerprint; a version gone upstream answers 409. */
    "GET artifacts/:key/content": {
      needs: ["artifacts"],
      match: matching(ARTIFACT_CONTENT_TAIL),
      scopedRead: true,
      ...changeRoute(async (change, url, _body, scopes): Promise<ArtifactContentPayload> => {
        // The tail its `match` admitted ends the path: a change handle is given no captures.
        const key = ARTIFACT_CONTENT_PATH_END.exec(url.pathname)?.[1];
        const fingerprint = url.searchParams.get("fingerprint") ?? "";
        if (key === undefined) throw new BadRequest("not an artifact key");
        if (!ARTIFACT_FINGERPRINT.test(fingerprint)) {
          throw new BadRequest("fingerprint must be an artifact version's fingerprint");
        }
        const C = scopeFor(change.session, scopes, "query.scope").right;
        const read = artifactReadOf(change, C);
        return await artifacts.content(
          read.ops,
          changeKey(change.id),
          read.ctx,
          key,
          fingerprint,
          previewMinter(change.id),
          read.account,
        );
      }),
    },

    /**
     * Package insight data for an added or changed dependency.
     */
    "GET dependency-insight": changeRoute(
      async (change, url): Promise<DependencyInsightPayload> => {
        const params = url.searchParams;
        const ecosystem = params.get("ecosystem") ?? "";
        const name = params.get("name") ?? "";
        const versionParam = params.get("version");
        const version = versionParam === "" || versionParam === null ? null : versionParam;
        const range = params.get("range") ?? "";
        const freshParam = params.get("fresh");
        const prevVersionParam = params.get("previousVersion");
        const previousVersion =
          prevVersionParam === "" || prevVersionParam === null ? undefined : prevVersionParam;
        const prevRangeParam = params.get("previousRange");
        const previousRange =
          prevRangeParam === "" || prevRangeParam === null ? undefined : prevRangeParam;
        const pinParam = params.get("pin");
        const pin = pinParam === "" || pinParam === null ? undefined : pinParam;

        const query: InsightQuery = {
          ecosystem,
          name,
          version,
          range,
          ...(freshParam === "1" ? { fresh: true } : {}),
          ...(previousVersion !== undefined ? { previousVersion } : {}),
          ...(previousRange !== undefined ? { previousRange } : {}),
          ...(pin !== undefined ? { pin } : {}),
        };

        validateInsightQuery(query);
        return await dependencyInsightFor(change).insight(query);
      },
    ),

    /**
     * Batch screen lockfile findings.
     */
    "POST dependency-screen": changeRoute(
      async (change, _url, body): Promise<DependencyScreenPayload> => {
        if (!isRecord(body)) {
          throw new BadRequest("expected JSON body");
        }
        const rawList = Array.isArray(body.items)
          ? body.items
          : Array.isArray(body.lookups)
            ? body.lookups
            : null;
        if (!rawList) {
          throw new BadRequest("expected { items: [{ lookup, previousLookup }] }");
        }
        if (rawList.length > 100) {
          throw new BadRequest("at most 100 items per request");
        }

        const screens: DependencyScreen[] = Array.from({ length: rawList.length });
        const validItems: DependencyScreenRequestItem[] = [];
        const validIndices: number[] = [];

        for (let i = 0; i < rawList.length; i++) {
          const rawItem = rawList[i];
          if (!isRecord(rawItem)) {
            screens[i] = { signals: [], unavailable: ["invalid lookup"] };
            continue;
          }
          let lookupObj: unknown;
          let prevLookupObj: unknown;

          if (isRecord(rawItem.lookup)) {
            lookupObj = rawItem.lookup;
            prevLookupObj = rawItem.previousLookup;
          } else if (typeof rawItem.name === "string" && typeof rawItem.ecosystem === "string") {
            lookupObj = rawItem;
            prevLookupObj = undefined;
          } else {
            screens[i] = { signals: [], unavailable: ["invalid lookup"] };
            continue;
          }

          if (!isRecord(lookupObj)) {
            screens[i] = { signals: [], unavailable: ["invalid lookup"] };
            continue;
          }

          const query: InsightQuery = {
            ecosystem: typeof lookupObj.ecosystem === "string" ? lookupObj.ecosystem : "",
            name: typeof lookupObj.name === "string" ? lookupObj.name : "",
            version: typeof lookupObj.version === "string" ? lookupObj.version : null,
            range: typeof lookupObj.range === "string" ? lookupObj.range : "",
            ...(typeof lookupObj.pin === "string" ? { pin: lookupObj.pin } : {}),
          };

          let isValid = true;
          try {
            validateInsightQuery(query);
          } catch {
            isValid = false;
          }

          let previousLookup: DependencyChangeItem["previousLookup"] = null;
          if (isValid && prevLookupObj !== undefined && prevLookupObj !== null) {
            if (!isRecord(prevLookupObj)) {
              isValid = false;
            } else {
              const prevQuery: InsightQuery = {
                ecosystem:
                  typeof prevLookupObj.ecosystem === "string" ? prevLookupObj.ecosystem : "",
                name: typeof prevLookupObj.name === "string" ? prevLookupObj.name : "",
                version: typeof prevLookupObj.version === "string" ? prevLookupObj.version : null,
                range: typeof prevLookupObj.range === "string" ? prevLookupObj.range : "",
                ...(typeof prevLookupObj.pin === "string" ? { pin: prevLookupObj.pin } : {}),
              };
              try {
                validateInsightQuery(prevQuery);
                // oxlint-disable-next-line no-unsafe-type-assertion
                previousLookup = prevLookupObj as DependencyChangeItem["previousLookup"];
              } catch {
                isValid = false;
              }
            }
          }

          if (!isValid) {
            screens[i] = { signals: [], unavailable: ["invalid lookup"] };
            continue;
          }

          validItems.push({
            // oxlint-disable-next-line no-unsafe-type-assertion
            lookup: lookupObj as NonNullable<DependencyChangeItem["lookup"]>,
            previousLookup,
          });
          validIndices.push(i);
        }

        if (validItems.length > 0) {
          const validScreens = await dependencyInsightFor(change).screen(validItems);
          for (let j = 0; j < validIndices.length; j++) {
            screens[validIndices[j]!] = validScreens[j] ?? { signals: [], unavailable: [] };
          }
        }

        return { screens };
      },
    ),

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
      needs: ["merge"],
      bodyNeeds: MERGE_BODY_NEEDS,
      mutation: "github",
      github: {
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
    },

    /**
     * The post-merge **Delete branch** button (and the retry for a merge whose
     * own deletion failed, or that left the checkbox unchecked). Its own fresh
     * read: the branch may already be gone — deleted by the repo setting, by
     * GitHub's own button, or by a colleague — and re-issuing `deleteRef` for a
     * ref that no longer exists is an error the user would read as a purr bug.
     */
    "POST merge/delete-branch": {
      needs: ["merge"],
      mutation: "github",
      github: {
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
    },

    /**
     * Enables auto-merge for the PR — merges automatically once all requirements
     * (status checks, reviews) pass.
     */
    "POST merge/enable-auto": {
      needs: ["merge", "autoMerge"],
      mutation: "github",
      github: {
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
    },

    /**
     * Disables auto-merge for the PR.
     */
    "POST merge/disable-auto": {
      needs: ["merge", "autoMerge"],
      mutation: "github",
      github: {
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
    },

    /**
     * Takes the PR out of its merge queue. A cancellation, like disable-auto:
     * authorisation only, never blocked by a merge in flight or by the PR's
     * start eligibility, and already-out is success (async-merge spec §3.2).
     */
    "POST merge/dequeue": {
      needs: ["merge", "mergeQueue"],
      mutation: "github",
      github: {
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
    },

    /**
     * Updates the PR's head branch from its base branch (update-branch design §3).
     * Bounded wait for the new head inside the own-mutation window.
     */
    "POST merge/update-branch": {
      needs: ["merge", "updateFromBase"],
      mutation: "github",
      github: {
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
    },

    /**
     * Rebases and publishes the unmerged stack in one atomic push.
     */
    "POST merge/rebase-stack": {
      needs: ["merge", "nativeStacks"],
      mutation: "github",
      github: {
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
      needs: ["reviewRequests"],
      mutation: "github",
      github: {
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
      needs: ["reviewRequests"],
      mutation: "github",
      github: {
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
    },

    /**
     * Removes a PENDING review request — never a submitted review, which
     * GitHub has no "un-submit" API for (see `github.removeReviewRequest`'s
     * doc for the REST-vs-GraphQL choice, and `ReviewStatusPill.tsx` for why the
     * UI only ever offers this on a still-pending row).
     */
    "DELETE review/reviewers": {
      needs: ["reviewRequests"],
      mutation: "github",
      github: {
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
    },

    /** Assigns `login` to the PR — independent of reviewers (see `github.addAssignee`). */
    "POST review/assignees": {
      needs: ["assignees"],
      mutation: "github",
      github: {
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
    },

    /** Marks the PR ready for review (`{ draft: false }`) or converts it to draft (`{ draft: true }`). */
    "POST review/draft": {
      needs: ["draftEdits"],
      mutation: "github",
      github: {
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
    },

    /** Closes the PR (`{ action: "close" }`) or reopens it (`{ action: "reopen" }`). */
    "POST review/state": {
      needs: ["closeReopen"],
      mutation: "github",
      github: {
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
            await changeOperationsOf(session, gh!, hostCapabilities()).setClosed(
              action === "close",
            );
            ackStamp = checksWriteStamp(ref, session, lease!);
            await acknowledgeOwnUpdate(ref, { ctx: ctxOf(session) });
          });
          return { ...checksOf(session, ref), ackStamp };
        },
      },
    },

    /** Unassigns `login` from the PR. */
    "DELETE review/assignees": {
      needs: ["assignees"],
      mutation: "github",
      github: {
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
    },

    "GET mentionable": {
      needs: ["people"],
      github: {
        session: ({ session }, ref, url): Promise<MentionablePayload> =>
          mentionable(session, url.searchParams.get("q") ?? ""),
      },
    },

    "GET notes": changeRoute(async (entry): Promise<NotesPayload> => await notesOf(entry)),

    "POST notes": changeRoute(async (entry, url, body): Promise<NotesPayload> => {
      const note = asNoteCreateBody(body);
      return await writeNotes(entry, (state) => store.addNote(state, note));
    }),

    "GET marks": changeRoute(async (entry, url, body, scopes): Promise<MarksPayload> => {
      const mode = currentWhitespaceMode();
      let currentScopes = scopes;
      let preparedSession = entry.session;
      for (let attempt = 0; attempt < 3; attempt++) {
        const resolved = scopeFor(preparedSession, currentScopes, "query.scope");
        const scope = resolved.scope;
        await marks.prepareUntilStable(preparedSession, () =>
          marks.prefetchLineMaps(preparedSession, [resolved], [], mode),
        );
        try {
          const { value, stamp } = await entry.session.ledger.read(async (s) => {
            const collector = createReadCollector();
            return withReadCollector(collector, async () => {
              const r = await resolvedScope(s, scope);
              const projected = await marks.projectMarks(s, r, mode);
              await scopeCoverage(s, r, mode);
              const identity = await identityOf(s, scope);
              return {
                base: r.left,
                head: r.right,
                coverage: marks.serializeCoverage(projected),
                identity,
                complete: !collector.incomplete,
                mode,
              };
            });
          });
          return { ...value, stamp };
        } catch (error) {
          if (
            error instanceof ScopeNotResolvedError &&
            entry.session.ledger.session !== preparedSession
          ) {
            preparedSession = entry.session.ledger.session;
            currentScopes = await prepareScopes(entry.id, preparedSession, url, body, "GET marks");
            continue;
          }
          throw error;
        }
      }
      throw new Error("retry limit reached");
    }),

    "POST marks/batch": {
      write: true,
      github: {
        session: async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
          return settleOperation(op, entry, ledgerReceipt, async () => {
            const batch = asMarkBatchBody(body);
            return await handleMarksBatch(entry, ref, batch);
          });
        },
      },
      // A mark checks the head it was made at: its turn in the lane starts by making the change's
      // session current (`fresh`).
      local: {
        write: async (session, body) =>
          markWritten(
            await prefetchedReviewWrite(session, reviewWriteOfBatch(asMarkBatchBody(body)), () =>
              localSessions.fresh(session.change),
            ),
          ),
      },
    },

    "POST marks": {
      write: true,
      github: {
        session: async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
          return settleOperation(op, entry, ledgerReceipt, async () => {
            return await handleMarksBatch(entry, ref, batchOfMark(asMarkBody(body)));
          });
        },
      },
      local: {
        write: async (session, body) =>
          markWritten(
            await prefetchedReviewWrite(
              session,
              reviewWriteOfBatch(batchOfMark(asMarkBody(body))),
              () => localSessions.fresh(session.change),
            ),
          ),
      },
    },
  };

  // A declared operation's route (`…/<provider>/<name>`) is told apart from every other change
  // route by its first segment, so no provider may be named as a change route's tail begins:
  // refused at startup, before the server listens. Read from the route table itself (and the
  // UI-state write, served before it).
  const routeHeads = new Set(
    [...Object.keys(changeRoutes), "PUT ui-state"]
      .map((key) => key.slice(key.indexOf(" ") + 1).split("/")[0])
      .filter((head) => head !== undefined && !head.startsWith(":")),
  );
  for (const name of providers.keys()) {
    if (routeHeads.has(name)) {
      throw new Error(`a local provider cannot be named ${name}: PR routes begin with it`);
    }
  }

  /** The pattern routes of `changeRoutes`, tried in order once no route's key is the tail. */
  const patternRoutes = Object.entries(changeRoutes).filter(
    ([, entry]) => entry.match !== undefined,
  );
  /**
   * The route `method` and `tail` name on a change, its key in `changeRoutes`, and its match on
   * the tail (the tail, then a pattern's captures); null when no route is named so.
   */
  const routeOf = (method: string | undefined, tail: string): ChangeRouted | null => {
    const key = `${method} ${tail}`;
    const exact = Object.hasOwn(changeRoutes, key) ? changeRoutes[key] : undefined;
    if (exact !== undefined && exact.match === undefined) {
      return { key, entry: exact, params: [tail] };
    }
    for (const [pattern, entry] of patternRoutes) {
      if (!pattern.startsWith(`${method} `)) continue;
      const params = entry.match?.(tail) ?? null;
      if (params !== null) return { key: pattern, entry, params };
    }
    return null;
  };

  /**
   * Serves a request on a change's path, the one entry for every change route of every provider,
   * once the change is classified and, for a local provider's, looked up (`parsePrPath`; one it
   * does not serve is answered by `serveRefused`). The route is found (`routeOf`) and refused
   * when the change is not served what it needs (`describeChange`), before any identity is
   * chosen and before anything is opened or acquired; then the request is admitted (a local
   * change's session entered, a GitHub PR's identity resolved and its session opened as its
   * route asks) and dispatched to its provider's handler. A route a provider's path does not
   * serve is answered as one that does not exist.
   */
  const serveChange = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: ChangeId,
    tail: string,
    state: ChangeRequestState,
  ): Promise<void> => {
    // The whitespace mode a local session read or refresh answers in: the request's, as it came.
    const mode = currentWhitespaceMode();
    const described = describeChange(id);
    if (id.kind === "github") state.ref = id.ref;
    const routed = routeOf(req.method, tail);
    const missing = routed && missingCapability(described.capabilities, routed.entry.needs ?? []);
    if (missing) throw new UnsupportedCapabilityError(missing);
    routed?.entry.validate?.(id, routed.params);
    const asked =
      routed && SNAPSHOT_BINDING_ROUTES.has(routed.key) ? url.searchParams.get("snapshot") : null;
    const snapshot: RouteSnapshot = {
      asked,
      bound: routed && SNAPSHOT_BOUND_ROUTES.has(routed.key) ? asked : null,
    };
    // What the body asks for is refused from the body alone, read first only where the change
    // lacks what it may ask for.
    let early: EarlyBody | null = null;
    const bodyNeeds = routed?.entry.bodyNeeds;
    if (bodyNeeds !== undefined && !described.capabilities[bodyNeeds.capability]) {
      try {
        early = { body: await readBody(req) };
      } catch (error) {
        early = { error };
      }
      if ("body" in early && bodyNeeds.asked(early.body)) {
        throw new UnsupportedCapabilityError(bodyNeeds.capability);
      }
    }
    if (id.kind === "local") {
      const serve = routed?.entry.local;
      // Not served on a local change: its session tells the client not to offer it.
      if (!routed || serve === undefined) throw new UnservedOperationError(`${req.method} ${tail}`);
      return await serveLocal(req, res, url, id, routed, serve, early, mode, snapshot);
    }
    const serve = routed?.entry.github;
    if (!routed || serve === undefined) {
      return await serveStatic(res, url.pathname, shell, shellPlatform);
    }
    return await serveGitHub(req, res, url, id.ref, routed, serve, early, state, snapshot);
  };

  /**
   * A request on a change no provider serves as named: answered as its refusal, unless it names a
   * registered local provider's change that provider no longer serves and its route reads only
   * the change's records (`ChangeRouteEntry.unserved`), which serves it.
   */
  const serveRefused = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    refusal: PrPathRefusal,
  ): Promise<void> => {
    const { unserved } = refusal;
    const routed = unserved === undefined ? null : routeOf(req.method, unserved.tail);
    const serve = routed?.entry.unserved;
    if (unserved !== undefined && routed && serve !== undefined) {
      return answerRoute(
        res,
        await serve({ url, address: unserved.address, params: routed.params }),
      );
    }
    const { status, code, error } = refusal.refused;
    return sendJson(res, status, { error, code });
  };

  /** A route's answer, unless it answered itself (a stream, bytes). */
  const answerRoute = (res: ServerResponse, answer: unknown): void => {
    if (res.headersSent || res.writableEnded) return;
    sendJson(res, 200, answer ?? { ok: true });
  };

  /**
   * Serves a local change's route from its own session: nothing here chooses an identity or takes
   * a lease. Every route but an unadmitted one runs on the session `localSessions.enter` admits,
   * which a release waits for, made current under that admission. A write registers its
   * operation id (`?op=&epoch=`) on the ledger this process holds before the change is entered
   * (`registerOperation`, as a GitHub write's is), and runs in the change's lane.
   */
  const serveLocal = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: LocalChangeId,
    { key, params }: ChangeRouted,
    serve: LocalServe,
    early: EarlyBody | null,
    mode: WhitespaceMode,
    snapshot: RouteSnapshot,
  ): Promise<void> => {
    if (early !== null && "error" in early) throw early.error;
    const body = early !== null ? early.body : carriesBody(req.method) ? await readBody(req) : null;
    const request: LocalRequest = {
      req,
      res,
      url,
      id,
      params,
      body,
      mode,
      snapshot: snapshot.asked,
    };
    if ("unadmitted" in serve) return answerRoute(res, await serve.unadmitted(request));
    if ("declared" in serve) {
      const [tail = "", provider, name = ""] = params;
      const declares = changeDispatch.registrationOf(id).declares ?? [];
      if (provider !== id.provider || !declares.includes(name)) {
        throw new UnservedOperationError(`${req.method} ${tail}`);
      }
      return await writeLocal(res, url, id, (session) => runDeclared(session, name, body));
    }
    if ("write" in serve)
      return await writeLocal(res, url, id, (session) => serve.write(session, body));
    if ("before" in serve && serve.before !== undefined) await serve.before(id);
    const { session, end } = await localSessions.enter(id);
    // The snapshot serving the change once the route ran: none to serve once a release began.
    const serving = (): string => {
      if (session.ledger.closing) throw new NotOwnerError(changeKey(id));
      return session.ledger.session.snapshotId;
    };
    try {
      requireSnapshot(snapshot.bound, () => session.snapshotId);
      let answer: unknown;
      try {
        answer =
          "read" in serve
            ? await serve.read({ ...request, session })
            : await serve.change(
                laneRouteChange(id, session),
                url,
                body,
                await prepareScopes(id, session, url, body, key),
                { signal: requestSignal(res) },
              );
      } catch (error) {
        requireSnapshot(snapshot.bound, serving);
        throw error;
      }
      requireSnapshot(snapshot.bound, serving);
      return answerRoute(res, answer);
    } finally {
      end();
    }
  };

  /**
   * Runs `run`, a local change's write, under its operation id: registered on the ledger this
   * process holds for the change (a retry after a lost answer is answered from the registry,
   * not run again), then on the session the change is entered with, until it settles.
   */
  const writeLocal = async (
    res: ServerResponse,
    url: URL,
    id: LocalChangeId,
    run: (session: LocalSession) => Promise<LocalWritten>,
  ): Promise<void> => {
    const opId = url.searchParams.get("op");
    const epochParam = url.searchParams.get("epoch");
    const op =
      opId !== null && epochParam !== null
        ? registerOperation(res, owners.getChange(id), opId, epochParam)
        : undefined;
    if (op === null) return;
    // Refused explicitly, never by a sweep of ids left pending: a write left unresolved on disk
    // keeps its id pending on purpose (`settleOperation`).
    let admitted: AdmittedLocalSession;
    try {
      admitted = await localSessions.enter(id);
    } catch (error) {
      op?.ops.refuse(op.id);
      throw error;
    }
    const { session, end } = admitted;
    try {
      if (op !== undefined && session.ledger !== op.ledger) {
        // The ownership the id was registered under ended before the write was admitted.
        op.ops.refuse(op.id);
        return sendStaleEpoch(res, session.ledger.epoch);
      }
      // The operation id settles on the write's own outcome (a `CommittedError` included),
      // before a provider's failure is attributed to it.
      const { answer, afterAnswer } = await fromProvider(id.provider, () =>
        settleOperation(op, { session }, carriedReceipt, () =>
          storeCommitted(session, () => run(session)),
        ),
      );
      sendJson(res, 200, answer);
      afterAnswer?.();
    } finally {
      end();
    }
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
    { key: routeKey, entry: route, params }: ChangeRouted,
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
      const named = namedIdentityOf(req, account.host().host);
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
        stampBinding(res, account.host().host, live);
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
        const via = isGetActing && !named ? routeViaOf(url, account.host().host) : undefined;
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
        if (live !== null) stampBinding(res, account.host().host, live);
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
      triggerViewerRefresh(ref, entry, ctxOf(entry.session).account, (r, e) =>
        refreshViewerStateForEntry(r, e),
      );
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
        const held = owners.get(`${ref.owner}/${ref.repo}`, ref.number);
        state.writeOpContext = registerOperation(res, held, op, epochParam, (ledger) => {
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
        scopes = await prepareScopes(githubChangeRef(ref), entry.session, url, body, routeKey);
      } catch (error) {
        if (routeKey === "POST refresh" && !rebuiltEntry && error instanceof LocalCopyGoneError) {
          entry = await rebuildForRefresh(ref, servedOrRefused());
          const end = entry.session.ledger.admit();
          if (res.closed || res.destroyed) end();
          else res.on("close", end);
          rebuiltEntry = true;
          scopes = await prepareScopes(githubChangeRef(ref), entry.session, url, body, routeKey);
        } else {
          throw error;
        }
      }
      const signal = requestSignal(res);
      const result = ("change" in serve
        ? await serve.change(githubRouteChange(entry, ref), url, body, scopes, { signal })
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

  // A launch target naming a locator is the dispatcher's, with no account: a local change opens
  // through its provider before listening, as a launch PR does; a GitHub locator is resolved as
  // its `owner/repo#number`; a refused one is the boot's launch error. Nothing is opened before
  // every provider's name is known to be servable (above): a refused registration fails startup
  // before any change is acquired, recovered or built.
  const launchLocator =
    pendingLaunchTarget !== null && locatorProvider(pendingLaunchTarget.trim()) !== null
      ? await changeDispatch.resolveLocator(pendingLaunchTarget.trim())
      : null;
  if (launchLocator !== null && pendingLaunchTarget !== null) {
    if ("refused" in launchLocator) {
      launchError = { target: pendingLaunchTarget, message: launchLocator.refused.error };
      pendingLaunchTarget = null;
    } else if (launchLocator.id.kind === "github") {
      pendingLaunchTarget = legacyKey(launchLocator.id.ref);
    } else {
      currentInitialPr = launchLocator.id;
      pendingLaunchTarget = null;
    }
  }
  const initialSession = currentInitialPr
    ? await preOpen(currentInitialPr, openInitialOnGitHub).catch((error: unknown) => {
        // A local change's failed pre-open is the tab's to report, as a deferred launch's is.
        if (currentInitialPr?.kind === "local") return null;
        throw error;
      })
    : null;

  account.onChange(() => {
    if (account.state().kind === "signed-in" && pendingLaunchTarget !== null) {
      void startPendingResolution();
    }
  });

  if (pendingLaunchTarget !== null) {
    void startPendingResolution();
  }

  /**
   * The auth payload: each stored identity's status from what is known of it (a live
   * non-default identity that is signed out needs sign-in; one not loaded stays available,
   * read without a credential), and a pinned identity the keychain refused named in `warning`
   * with `keychainRetry`, whatever the default's own state: such a refusal otherwise has no
   * place to show, and its tab has no way to Try again (`POST /api/auth/keychain-retry`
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
    const profile = account.host();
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
            url: ssoAuthoriseUrl(profile, org.login),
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
    if (payload.you === undefined && providers.size === 0) return payload;
    const github = payload.you ?? (payload.login === null ? [] : [payload.login]);
    const subjects: Record<string, string[]> = { [GITHUB_PROVIDER]: github };
    for (const [name, registration] of providers) {
      subjects[name] = registration.viewer === undefined ? [] : [registration.viewer];
    }
    return { ...payload, subjects };
  };

  /**
   * Prunes `provider`'s changes it no longer serves (`pruneRetiredLocalChanges`), skipping any
   * this process owns: after an operation replaced its change, and once at startup.
   */
  const pruneRetired = async (provider: string): Promise<void> => {
    const registration = providers.get(provider);
    if (registration === undefined) return;
    try {
      await pruneRetiredLocalChanges(provider, registration, (locator) => owners.holds(locator));
    } catch (error) {
      console.error(`purr: ${provider}'s retired changes could not be pruned`, error);
    }
  };
  for (const provider of providers.keys()) void pruneRetired(provider);

  /**
   * The changes the local providers offer to open, each named by the ref its locator resolves to.
   * A provider whose offers cannot be read offers none, and the landing page still opens.
   */
  const localChangeOffers = async (): Promise<LocalChangeOfferPayload[]> => {
    const listed = await Promise.all(
      [...providers].map(async ([provider, registration]) => {
        try {
          const offers = (await registration.offers?.()) ?? [];
          return await Promise.all(
            offers.map(async ({ name, number, title, tour, scenario }) => {
              const locator = localLocator({ provider, name, number });
              if (locator === undefined) return [];
              const resolved = await changeDispatch.resolveLocator(locator);
              return "id" in resolved
                ? [{ ref: wire(resolved.id), title, tour, ...(scenario ? { scenario } : {}) }]
                : [];
            }),
          );
        } catch (error) {
          console.error(`purr: ${provider}'s offered changes could not be read`, error);
          return [];
        }
      }),
    );
    return listed.flat(2);
  };

  /** What every auth route answers: the accounts' payload, with reach's SAML warnings and you. */
  const authAnswer = (): AuthPayload =>
    authWithKeys(
      account.host().host,
      withSubjects(withYou(withNeedsAuthorising(authAnswerOfAccounts()))),
    );

  const routes: Record<string, RouteHandler> = {
    "GET /api/boot": async (): Promise<BootPayload> => {
      const p = startPendingResolution();
      if (p) await p;
      const currentRepo = await unadmittedRootGithub.currentRepoOrNull();
      const viewer = await viewerLogin();
      const auth = authAnswer();
      const deliveredError = launchError;
      launchError = null;
      return {
        initialPr: currentInitialPr ? wireOrNull(currentInitialPr) : null,
        localChanges: await localChangeOffers(),
        launchError: deliveredError,
        currentRepo,
        viewer,
        // No background downloads wired in ⇒ every clone really is eager, which
        // is what the opening view's copy should say.
        historyPolicy: deepen ? effectiveHistoryPolicy() : "eager",
        ...auth,
      };
    },

    "GET /api/auth": async (): Promise<AuthPayload> => {
      return authAnswer();
    },

    "POST /api/auth/keychain-retry": async (_url, _body, _signal, req): Promise<AuthPayload> => {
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

    "POST /api/auth/device": async (
      _url,
      _body,
      _signal,
      req,
    ): Promise<DeviceCodeResponsePayload> => {
      rejectStaleRevision(account, req);
      return await deviceFlow.start();
    },

    "DELETE /api/auth/device": (_url, _body, _signal, req): { ok: true } => {
      rejectStaleRevision(account, req);
      deviceFlow.cancel();
      return { ok: true };
    },

    "GET /api/auth/gh-accounts": async (_url, _body, _signal, req): Promise<GhAccountsPayload> => {
      rejectStaleRevision(account, req);
      const listed = await account.ghAccounts();
      return {
        supported: listed.supported,
        installed: listed.installed,
        accounts: listed.accounts.map(({ name, active }) => ({ name, active })),
      };
    },

    "POST /api/auth/gh": async (_url, body, _signal, req): Promise<SignInPayload> => {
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
          throw new BadRequest(
            `GitHub CLI is not signed in to ${account.host().host}`,
            "gh-unavailable",
          );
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

    "POST /api/auth/token": async (_url, body, _signal, req): Promise<SignInPayload> => {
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

    "POST /api/auth/identities/activate": async (
      _url,
      body,
      _signal,
      req,
    ): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, account.host().host);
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

    "POST /api/auth/identities/remove": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, account.host().host);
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
    "POST /api/auth/identities/reach-refresh": async (
      _url,
      body,
      _signal,
      req,
    ): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, account.host().host);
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
    "POST /api/auth/identities/load": async (_url, body, _signal, req): Promise<AuthPayload> => {
      if (!census().severalStored) throw new NotFound("no identity to load");
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, account.host().host);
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
    "POST /api/auth/identities/profile": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId, label, color } = asIdentityProfileBody(body, account.host().host);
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
    "POST /api/auth/confirm": async (_url, body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      const { userId } = asUserIdBody(body, account.host().host);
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
    "POST /api/auth/sign-out": async (_url, _body, _signal, req): Promise<AuthPayload> => {
      rejectStaleRevision(account, req);
      try {
        await account.signOut();
        return authAnswer();
      } catch (err: unknown) {
        throw authRouteError(err);
      }
    },

    /** The Mermaid render frame's document, under its own policy (`@purr/mermaid-frame`). */
    "GET /api/mermaid-frame": async (_url, _body, _signal, _req, res): Promise<void> => {
      const frame = await mermaidFrame();
      if (frame === null) {
        const hint = 'the diagram renderer isn\'t built: run "bun run build:web"\n';
        res.writeHead(503, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(Buffer.byteLength(hint)),
          "x-content-type-options": "nosniff",
        });
        res.end(hint);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...mermaidFrameHeaders(frame.csp, PERMISSIONS_POLICY),
      });
      res.end(frame.html);
    },

    "GET /api/connectivity": (): ConnectivityPayload => {
      return {
        ...connectivity.snapshot(),
        outboxCount: outbox.outboxCount(hostStateDir(), identities.signedIn),
        lastSync: dispatch.getLastSync(),
      };
    },

    /**
     * Server-Sent Events stream for push notifications (e.g. progressive move detection).
     */
    "GET /api/events": (url, _body, _signal, req, res): void => {
      // A window names itself, so its stream holds the leases on the PRs it
      // shows (`PUT /api/presence`) for as long as it is open, and a minute
      // after (review-revision spec §2.5).
      const window = url.searchParams.get("window");
      const disconnect =
        window && window.length <= 100 && !eventBroker.isClosed
          ? owners.connect(window)
          : undefined;
      eventBroker.handleConnection(req, res, disconnect);
    },

    /** The PRs a window shows a tab for: the PRs it leases (spec §2.5). */
    "PUT /api/presence": async (_url, body): Promise<{ ok: true }> => {
      const presence = asPresenceBody(body);
      const { window, seq } = presence;
      // The wire names changes by locator and identities by key; ownership leases a change under
      // its `changeKey`, and hints keep GitHub's own PR keys and user ids. A locator this purr
      // does not serve, or a key that names no identity here, is none of this purr's.
      const resolved = await Promise.all(
        presence.prs.map(async (value) => {
          const resolution = await changeDispatch.resolveLocator(value);
          return { value, id: "id" in resolution ? resolution.id : null };
        }),
      );
      const idOf = new Map<string, ChangeId>();
      for (const { value, id } of resolved) if (id) idOf.set(value, id);
      const prs = [...new Set([...idOf.values()].map(changeKey))];
      // Only GitHub's PRs have identities: a local change's hint is dropped.
      const githubHints = Object.entries(presence.acting ?? {}).flatMap(([value, key]) => {
        const id = idOf.get(value);
        return id?.kind === "github" ? [[id, key] as const] : [];
      });
      const accepted = owners.lease(window, seq, prs);
      // Its tab identities replace the window's hints only with a lease accepted (an older
      // update changes nothing). With one stored identity they are ignored (spec §12) and the
      // window's hints are cleared, as when `acting` is absent (its gate closed). A hint counts
      // only while the identity it names is live and can act; it never builds a context. Only
      // GitHub's PRs have identities: a local change's hint is dropped. An update naming no
      // identity clears the hints with nothing to weigh, so the account is not read; one whose
      // identities all name registered local changes says nothing of GitHub, so the window's
      // hints stand.
      const actingKeys = Object.keys(presence.acting ?? {});
      if (accepted && actingKeys.length === 0) bindings.noteRemembered(window, new Map());
      else if (accepted && !actingKeys.every(servedWithoutAccount)) {
        const host = account.host().host;
        const hinted = new Map(
          githubHints.flatMap(([id, key]) => {
            const named = userIdOfKey(key, host);
            return "userId" in named ? [[changeKey(id), named.userId] as const] : [];
          }),
        );
        bindings.noteRemembered(window, census().severalStored ? hinted : new Map());
      }
      // Any presence update: bindings no window shows, with no session and no flight, go,
      // memory only (S4-05). A lease that lapsed without an update is caught here too.
      bindings.evictIdle();
      return { ok: true };
    },

    /**
     * Durable UI state, read ONCE at web-app boot (before the store
     * initialises, so the app never paints defaults and then snaps) and
     * patched by the two PUTs below. See src/uiState.ts.
     */
    "GET /api/ui-state": (): UiStatePayload => {
      const instance = uiStateStore.instanceKey(shell);
      return uiStateStore.buckets(uiStateStore.load(instance), instance);
    },

    "GET /api/whitespace-mode": (): WhitespaceModePayload => ({ mode: currentWhitespaceMode() }),

    "PUT /api/whitespace-mode": async (_url, body): Promise<WhitespaceModePayload> => {
      const { mode } = asWhitespaceModeBody(body);
      const before = currentWhitespaceMode();
      await setWhitespaceMode(mode);
      const after = currentWhitespaceMode();
      if (before !== after) {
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
      }
      return { mode: after };
    },

    "PUT /api/ui-state/global": (_url, body): UiStateGlobalResult => {
      const state = uiStateStore.load(uiStateStore.instanceKey(shell));
      const checked = asUiStatePatch(body);
      const result = uiStateStore.patchGlobal(state, checked.patch);
      uiStateStore.save(state);
      if (
        "theme" in checked.patch &&
        !("theme" in result.rejected) &&
        isThemePref(result.bucket.theme)
      ) {
        onThemeChange?.(result.bucket.theme);
      }
      return { global: result.bucket, ...rejectedKeys(checked.rejected, result.rejected) };
    },

    /**
     * THIS instance's session — the open-tab strip. Scoped server-side by working
     * directory, or one fixed key for the desktop app (see `instanceKey`), so
     * two purr instances running at once keep their own strips instead of
     * overwriting each other's, while still sharing the display prefs in `global`.
     */
    "PUT /api/ui-state/session": (_url, body): UiStateSessionResult => {
      const instance = uiStateStore.instanceKey(shell);
      const state = uiStateStore.load(instance);
      const checked = asUiStatePatch(body);
      const result = uiStateStore.patchSession(state, instance, checked.patch);
      uiStateStore.save(state);
      return { session: result.bucket, ...rejectedKeys(checked.rejected, result.rejected) };
    },

    // Shares the searcher's 30s cache (see `cachedRecents`): the finder opens by
    // hitting this route AND the search route together, and an uncached call here
    // spent a second `gh repo view` + `gh pr list` for the identical answer.
    "GET /api/prs/recent": async (): Promise<RecentPrsPayload> => ({
      prs: githubWireRefs(account.host().host, await cachedRecents()),
    }),

    // `scope=` is the chip: `repo:owner/name`, `user:owner`, or `all`. An
    // unrecognized value degrades to a global search rather than 400ing. The
    // signal lets a keystroke the user has already typed past release its
    // parked slot instead of being searched for nobody.
    "GET /api/prs/search": async (url, _body, signal): Promise<SearchPrsPayload> => {
      const answer = await searchPrs({
        query: url.searchParams.get("q") ?? "",
        scope: parseScopeParam(url.searchParams.get("scope")),
        signal,
      });
      return { ...answer, prs: githubWireRefs(account.host().host, answer.prs) };
    },

    /**
     * The PR dashboard's data source: one filtered, sorted page. Every
     * param degrades to a default rather than 400ing, same discipline as
     * `scope=` above — a stale/mistyped query string should show SOMETHING,
     * not break the page. `unresolved=1` only takes effect for the
     * `Created` filter (author's own PRs — the only place "unresolved
     * comments on MY PR" means anything); MEASURED (not estimated) to cost
     * zero additional `gh` spawns — see `github.ts`'s `REVIEW_THREADS_SELECTION`
     * doc — it is opt-in because the GraphQL POINT cost of the wider
     * selection is still unmeasured against live GitHub.
     *
     * Forwards the dispatcher's `signal` so a parked `q=` text search whose
     * caller typed past it releases its latest-wins slot instead of spawning a
     * wasted `gh` call; first-page fetches run through `browsePrs`'s
     * single-flight cache so the next caller for the same key gets the warm
     * answer. With two or more stored identities, an involvement filter
     * reads every live identity that can act (`mergedBrowse`): the signal reaches
     * each identity's own browser the same way, and each first page goes
     * through that identity's own cache.
     */
    "GET /api/prs/browse": async (url, _body, signal): Promise<BrowsePayload> => {
      const filter = parseFilterParam(url.searchParams.get("filter"));
      const request = {
        scope: parseScopeParam(url.searchParams.get("scope")),
        filter,
        state: parseStateParam(url.searchParams.get("state")),
        sort: parseSortParam(url.searchParams.get("sort")),
        authors: parseAuthorsParam(url.searchParams.get("authors")),
        q: url.searchParams.get("q") ?? undefined,
        signal,
        after: url.searchParams.get("after") ?? undefined,
        recentlyClosed: url.searchParams.get("recentlyClosed") === "1",
        unresolvedThreads: filter === "author" && url.searchParams.get("unresolved") === "1",
      };
      // Two or more stored identities (even when only one can act, and it is not the default):
      // every answer lists each in `sources`. Involvement filters merge every live acting
      // identity's list; `filter === "all"` stays at 1 GitHub search by picking one serving
      // candidate (explicit `?identities=`, remembered choice, stored reach, or default) and
      // running `mergedBrowse` restricted to that 1 candidate. One stored identity reads as
      // before, through `browsePrs`.
      const { stored: storedIdentities, severalStored, acting } = census();
      if (severalStored) {
        if (acting.length === 0) {
          // Nobody can act: the default's own (signed-out) answer, every identity listed.
          const { rows, total, cursor, remote } = await browsePrs(request);
          const viewer = await viewerLogin();
          const sources = storedIdentities.flatMap(({ userId }): BrowseSource[] => {
            const key = identityKey(account.host().host, userId);
            return key === undefined ? [] : [{ identityKey: key, status: "signed-out" }];
          });
          return browseWithKeys(account.host().host, {
            rows,
            total,
            cursor,
            viewer,
            remote,
            sources,
          });
        }
        const requested = browseIdentitiesOf(url, account.host().host);
        const isAll = filter === "all";
        const chosenId = isAll
          ? pickAllBrowseIdentity({
              candidates: acting,
              requestedIdentities: requested,
              target: extractBrowseTarget(request.scope, request.q),
              liveFor: (userId) => identities.liveFor({ userId }),
              loaded: (ctx) => identities.loaded(ctx),
              choices: identityChoices,
              reach: identityReach,
              defaultUserId: identities.default.account.storedUserId(),
              now,
            })
          : null;
        if (!isAll || chosenId !== null) {
          const merged = await mergedBrowse({
            ...request,
            identities: isAll && chosenId !== null ? [chosenId] : requested,
            // The budget floor is a multi-identity rule; a single identity reads as before.
            background: url.searchParams.get("background") === "1",
            ...(isAll ? { singleIdentityMode: true } : {}),
          });
          const viewer = await viewerLogin();
          return browseWithKeys(account.host().host, {
            rows: merged.rows,
            total: merged.total,
            ...(merged.totalExact === false ? { totalExact: false } : {}),
            ...(merged.cursor === undefined ? {} : { cursor: merged.cursor }),
            viewer,
            remote: merged.remote,
            sources: merged.sources,
          });
        }
      }
      const { rows, total, cursor, remote } = await browsePrs(request);
      const viewer = await viewerLogin();
      return browseWithKeys(account.host().host, { rows, total, cursor, viewer, remote });
    },

    /**
     * The tab indicator's aggregated feed: one request for every open tab
     * instead of one per tab, keyed by each tab's own `owner/repo#number`
     * string (the same `prTabKey` the web client already computes for
     * `?prs=<key,key,…>`). See `Poller.activity`'s doc for what reading this
     * costs: it keeps an already-tracked key hot, exactly like any other
     * PR-scoped request's `touch` would, but spends no `gh` call of its own
     * and never seeds a ref that isn't tracked yet — a key that doesn't
     * parse as `owner/repo#number` is a 400 (a client bug), but a
     * well-formed key the poller has simply never observed answers with the
     * same empty snapshot an untracked ref gets from `checks()`, not an
     * error: the tab's own session queries are what actually start tracking.
     * Capped and deduplicated at `MAX_PR_KEYS` by the shared `parsePrKeys`:
     * the tab strip is user-driven, but nothing stops a hand-edited `?prs=`
     * (or a client bug) from repeating a key or asking for far more than any
     * real tab strip would ever hold — the cap keeps one request bounded, and
     * deduping means a repeated key costs one `poller.activity()` call, not N.
     */
    "GET /api/activity": async (url): Promise<Record<string, PrActivityPayload>> => {
      // `prs` and `active` are dispatched apart: GitHub's poller watches only GitHub's PRs, and
      // a local change answers from its own session.
      const prs = await dispatchedPrKeys(url.searchParams.get("prs"));
      poller.noteOpen(githubKeysOf(prs).map(({ ref }) => ref));
      if (url.searchParams.has("active")) {
        const rawActive = url.searchParams.get("active")?.trim();
        // A local change whose provider fails is no GitHub PR either.
        const active = rawActive
          ? ((await batchPart(rawActive, () => changeDispatch.resolveLocator(rawActive))) ?? null)
          : null;
        if (rawActive && active !== null && "refused" in active && active.refused.status === 400) {
          throw new BadRequest("invalid active PR locator");
        }
        // A local change (or one not served here) is no GitHub PR the poller hurries.
        poller.noteActivity(
          active && "id" in active && active.id.kind === "github" ? active.id.ref : null,
        );
      } else {
        poller.noteActivity(undefined);
      }
      const entries = await Promise.all(
        prs.map(async ({ key, id }) => {
          const activity: PrActivityPayload | undefined =
            id.kind === "github"
              ? {
                  ...wireActivity(account.host().host, id.ref, poller.activity(id.ref)),
                  ref: wire(id),
                }
              : await batchPart(key, () => localActivity(id));
          return activity === undefined ? null : ([key, activity] as const);
        }),
      );
      return Object.fromEntries(entries.filter((entry) => entry !== null));
    },

    /**
     * Every named tab's at-a-glance identity — title, author, state,
     * branches — in ONE budget-gated GraphQL call (design
     * `2026-09-03-tab-identity-design.md` §3). The tab strip's boot batch:
     * without it, a restored tab that was never activated this launch has no
     * way to learn its own title short of building its session, which is
     * three `gh` subprocesses and (cold) a bare clone.
     *
     * Deliberately NOT a PR-scoped route (`parsePrPath`), so it never reaches
     * `openTracked`: no session, no clone, no `poller.touch`. Same `?prs=`
     * parser, dedupe and cap as `GET /api/activity` above. Never throws for a
     * remote failure — the strip must paint whatever purr already has, so an
     * offline/rate-limited/refused call answers 200 with saved titles and a
     * `remote.status` that says why (`src/prIdentity.ts`).
     */
    "GET /api/prs/identity": async (url): Promise<PrIdentitiesPayload> => {
      // GitHub answers GitHub's PRs (and text references) in one batch; a local change answers from its provider.
      const prs = await dispatchedPrKeys(url.searchParams.get("prs"));
      const asked = [...githubKeysOf(prs), ...parseTextRefs(url.searchParams.get("refs"))];
      const locals = await Promise.all(
        prs.map(async ({ key, id }) =>
          id.kind === "local"
            ? ([key, await batchPart(key, () => localIdentity(id))] as const)
            : null,
        ),
      );
      const localIdentities: Record<string, PrIdentity> = {};
      for (const entry of locals) if (entry?.[1]) localIdentities[entry[0]] = entry[1];
      if (asked.length === 0) {
        // Local changes only: nothing of GitHub's is read.
        return { identities: localIdentities, remote: { status: "ok", remaining: null } };
      }
      // One read per PR, however many spellings name it: each spelling gets its answer.
      const refs = new Map<string, PrRef>();
      for (const { ref } of asked) if (!refs.has(legacyKey(ref))) refs.set(legacyKey(ref), ref);
      poller.noteOpen([...refs.values()]);
      const answered = wireIdentities(
        account.host().host,
        asked,
        await prIdentities([...refs.values()]),
      );
      const byKey: Record<string, PrIdentity> = { ...answered.identities, ...localIdentities };
      for (const { key, id } of prs) {
        if (id.kind === "local") continue;
        const identity = answered.identities[key];
        if (identity) byKey[key] = { ...identity, ref: wire(id) };
      }
      return { ...answered, identities: byKey };
    },

    /**
     * Resolves free text to a canonical PR ref — parse only, NO session
     * build. The session builds when the client's own `GET …/session`
     * arrives (`openTracked`), off this response's critical path: a cold
     * auto-clone takes tens of seconds and used to hold the selector (and
     * its response) hostage for all of it. A build failure surfaces on that
     * GET, which is exactly what the client's session-error escape watches.
     */
    "POST /api/pr/open": async (_url, body): Promise<OpenPrResult> => {
      const { ref: text } = asOpenBody(body);
      const located = await locatedPrText(text.trim(), (locator) =>
        changeDispatch.resolveLocator(locator),
      );
      if (located !== undefined && "refused" in located) {
        throw new ChangeRefusedError(located.refused);
      }
      if (located !== undefined) return { ref: wire(located.id) };
      // Bare numbers scope to gh's resolved base repo (upstream in a fork). A URL opens only when
      // it is on the configured host's web origin, and an `/issues/N` link opens as PR N: GitHub
      // serves a PR at its issue URL too, and a comment link the reader clicks is one the server
      // confirmed a PR. Of the refusals, only a bare number's is named: "cannot parse: 42" sent
      // users chasing the wrong problem.
      const origin = account.host().web;
      const issue = parseGithubLink(text.trim(), origin);
      const read =
        issue?.kind === "issue"
          ? { ref: { owner: issue.owner, repo: issue.repo, number: issue.number } }
          : await parsePrText(text, {
              origin,
              currentRepo: () => unadmittedRootGithub.currentRepoOrNull(),
            });
      if (read === undefined || !("ref" in read)) {
        throw new BadRequest(
          read?.refusal === "needs-repo" ? read.reason : `cannot parse PR reference: ${text}`,
        );
      }
      const wired = wiredPrText(wireOrNull, account.host().host, read.ref);
      if (!("ref" in wired)) throw new BadRequest(wired.reason);
      return { ref: wired.ref };
    },

    /**
     * Text naming a PR (pasted text, a PR URL, a legacy `#pr=owner/repo/N` hash, a command-line
     * argument) to a ref with its locator, or why none (`src/prResolve.ts`). Parse only, like
     * `POST /api/pr/open`: no session is built.
     */
    "POST /api/prs/resolve": async (_url, body): Promise<PrResolveResult> => {
      const { text } = asResolveBody(body);
      return resolvePrText(text, {
        host: () => account.host().host,
        origin: () => account.host().web,
        currentRepo: () => unadmittedRootGithub.currentRepoOrNull(),
        resolveArgument: (argument) =>
          resolveLaunchTarget(unadmittedRootGithub, argument, {
            origin: account.host().web,
            capabilities: hostCapabilities(),
          }),
        resolveLocator: (locator) => changeDispatch.resolveLocator(locator),
        wire: wireOrNull,
      });
    },

    /** Settings → Storage's data source (design §5), and `purr list`'s cache line. */
    "GET /api/storage": async (): Promise<StoragePayload> => {
      if (!storage) throw new StorageDisabledError();
      const payload = await storage.payload();
      return {
        ...payload,
        host: account.host().host,
      };
    },

    "PUT /api/storage/policy": async (_url, body): Promise<StoragePolicy> => {
      if (!storage) throw new StorageDisabledError();
      return storage.setPolicy(asStoragePolicyBody(body, loadPolicy()));
    },

    /**
     * `dryRun` runs the SAME plan the real gc would, without touching the
     * filesystem — Settings' "Clean up now" calls this first and shows the
     * plan before calling again without it (design §3/§5).
     */
    "POST /api/storage/gc": async (_url, body): Promise<GcResult> => {
      if (!storage) throw new StorageDisabledError();
      const gcOptions: GcOptions = asGcBody(body);
      return storage.gc(gcOptions);
    },

    /** Usage telemetry state and prospective payload (Settings → Privacy, first-run dialog). */
    "GET /api/usage": async (): Promise<UsagePayload> => usagePayloadNow(),

    "PUT /api/usage": async (_url, body): Promise<UsagePayload> => {
      const { optOut } = asUsageBody(body);
      const res = await setOptOut(optOut, process.env);
      if (!res) throw new Error("failed to update usage settings");
      return usagePayloadNow();
    },

    /**
     * Records disclosure on dialog dismissal. With { optOut: true } ("Don't send"),
     * both records disclosure and opts out in one call.
     */
    "POST /api/usage/notice": async (_url, body): Promise<UsagePayload> => {
      const options = asUsageNoticeBody(body);
      const ok = await recordDisclosure("gui", process.env, true, options);
      if (!ok) throw new Error("failed to record usage notice disclosure");
      return usagePayloadNow();
    },

    "GET /api/ai/provider": async (): Promise<AiChosenPayload> => ({
      provider: aiSettings().chosen(),
    }),

    "GET /api/ai/settings": async (): Promise<AiSettingsPayload> => await aiSettings().payload(),

    "PUT /api/ai/settings": async (_url, body): Promise<AiSettingsPayload> => {
      await aiSettings().update(settingsBodyOf(body));
      return await aiSettings().payload();
    },

    "PUT /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      const { provider, key } = keyBodyOf(body);
      await aiSettings().setKey(provider, key).finally(sweepConversations);
      return await aiSettings().payload();
    },

    "DELETE /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      // Also when the keychain kept the key: it is not used any more.
      await aiSettings().removeKey(vendorBodyOf(body).provider).finally(sweepConversations);
      return await aiSettings().payload();
    },

    /** Asks the provider a short question, which costs what any other does. */
    "POST /api/ai/test": async (_url, body): Promise<AiTestResult> => {
      const { provider, expected } = providerBodyOf(body);
      return await aiSettings().test(provider, expected);
    },

    "POST /api/storage/import": async (): Promise<{ copied: string[]; kept: string[] }> => {
      const host = account.host().host;
      if (isDefaultHost(host)) {
        throw new BadRequest("cannot import legacy data into github.com");
      }
      const result = await importLegacy(host);
      storage?.invalidatePayload();
      return result;
    },
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    // A PR route answers as its bound identity (spec §8.3); everything else as the default.
    let stampAccount = account;
    // Stamped when the headers go out, unless the answer is about local changes only.
    stampAccountRevision(res, () => stampAccount);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return sendJson(res, 400, { error: "bad request url" });
    }
    const secFetchSite =
      typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"] : undefined;
    if (
      !isSameOrigin(req.headers.origin, req.headers.host) ||
      isCrossSiteApiFetch(secFetchSite, url.pathname)
    ) {
      // Refused before anything is read: it names no account either.
      answerWithoutAccount(res);
      return sendJson(res, 403, { error: "cross-origin request rejected" });
    }
    // The global asset proxy is retired. Every form of it (no `pr`, a legacy or a locator
    // `pr`, an identity header alone) is refused here, before any account, context or lease is
    // read: images are minted per change (`…/asset-urls`) and redeemed under it (`…/asset/…`).
    if (url.pathname === RETIRED_ASSET_PROXY) {
      answerWithoutAccount(res);
      return sendJson(res, 410, {
        error: "the asset proxy is retired: images are read through their change",
        code: "retired",
      });
    }
    // `close` fires on every request, successful or not; only a close with
    // no response written is an abandoned request.
    const abandoned = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) abandoned.abort();
    });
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
      const signal = AbortSignal.any([abandoned.signal, AbortSignal.timeout(assetTimeoutMs)]);
      let result: AssetResult;
      try {
        result = await fetchAsset(target, authorize, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        if (abandoned.signal.aborted) return; // the client hung up: nobody to answer
        return sendJson(res, 504, { error: "upstream asset timed out" });
      }
      if (!result.ok) return sendJson(res, result.status, { error: result.error });
      sendUntrustedBytes(res, result.bytes, result.contentType, cacheControl, result.filename);
    };
    // The body, read first for a route whose body names changes, so they are classified with
    // the rest.
    let earlyBody: { body: unknown } | { error: unknown } | null = null;
    const inputs = CHANGE_INPUTS[`${req.method} ${url.pathname}`];
    if (inputs?.body) {
      try {
        earlyBody = { body: await readBody(req) };
      } catch (error) {
        earlyBody = { error };
      }
    }
    // Every change the request names is classified first, with nothing awaited: its path, or the
    // inputs its route reads, validated by the route's own parsers (an input they refuse is left
    // to the route, which answers it). A request naming only local changes is answered without
    // the account: no revision stamp, no account read.
    const pathNamed = parsePrPath(url.pathname, changeDispatch);
    let localOnly: boolean[] = [];
    if (pathNamed !== null) localOnly = [!classifiedNeedsAccount(pathNamed)];
    else if (inputs && !(earlyBody && "error" in earlyBody)) {
      try {
        localOnly = inputs.texts(url, earlyBody?.body).map(servedWithoutAccount);
      } catch {
        localOnly = [];
      }
    } else {
      // A UI-state bucket write names its change in the path, though no session serves it.
      try {
        const named = uiStatePrLocator(req.method, url.pathname);
        if (named !== null) localOnly = [servedWithoutAccount(named)];
      } catch {
        localOnly = [];
      }
    }
    if (localOnly.length > 0 && localOnly.every(Boolean)) answerWithoutAccount(res);
    // Only a registered local provider's lookup is awaited. A lookup's or a local serve's failure
    // is answered as every route's error is, below.
    let earlyError: { error: unknown } | null = null;
    let prPath: PrPathMatch | PrPathRefusal | null = null;
    if (pathNamed && "lookup" in pathNamed) {
      try {
        prPath = await pathNamed.lookup();
      } catch (error) {
        earlyError = { error };
      }
    } else {
      prPath = pathNamed;
    }
    if (prPath && "refused" in prPath) return await serveRefused(req, res, url, prPath);
    if (isGatedWrite(req.method, url.pathname, pathNamed !== null) && !speaksCurrentProtocol(req)) {
      const { status, code, error } = clientOutdatedRefusal;
      return sendJson(res, status, { error, code });
    }
    // Who answers is this computer's setting: signing in or out meanwhile costs no page its answer.
    const aiSettingsAsked = url.pathname.startsWith(GLOBAL_AI_ROUTES);
    if (aiSettingsAsked) answerWithoutAccount(res);
    // Every AI route, a change's or purr's own, answers only the pages purr opened.
    const asksAi =
      aiSettingsAsked || (prPath !== null && "tail" in prPath && prPath.tail.startsWith("ai/"));
    if (asksAi && !isSecret(req.headers[PAGE_SECRET_HEADER.toLowerCase()], pageSecret)) {
      const { status, code, message } = new AiRefusedError("ai-unknown-page");
      return sendJson(res, status, { error: message, code });
    }
    // Images on a surface that reads for no change are judged here, with no account read and
    // nothing minted (`accountFreeAssetUrl`).
    if (req.method === "POST" && GLOBAL_ASSET_URLS_PATH.test(url.pathname)) {
      answerWithoutAccount(res);
      let asked: GlobalAssetUrlsBody;
      try {
        asked = asGlobalAssetUrlsBody(await readBody(req));
      } catch (error) {
        return sendJson(res, 400, {
          error: error instanceof Error ? error.message : "invalid body",
          code: "invalid-body",
        });
      }
      const urls = asked.urls.map((text) => accountFreeAssetUrl(text, req.headers.host));
      return sendJson<AssetUrlsPayload>(res, 200, { urls });
    }
    /**
     * The clone a LIVE session's `dir` points at can vanish out from under
     * it — evicted by this process's own janitor (past the grace floor,
     * §2.2), or by `purr gc --all` from another terminal (which has no
     * `SessionManager` of its own and so protects nothing at all — the
     * accepted cross-instance gap, §6). Every git call below used to fold
     * "the repo directory is gone" into the same empty/null answer as
     * "git ran and legitimately found nothing", so a route hit after that
     * happened served a silent 200 with an empty diff or line array —
     * `git.RepoMissingError` (thrown by `gitOrNull` specifically for the
     * gone-directory case) is what this route dispatch catches instead.
     * Never a bare 500: 503 with a stable `code`, and the cached session is
     * invalidated so the NEXT request for this PR rebuilds from scratch —
     * `resolveRepoDir`'s own `exists()` check is false for the gone path,
     * so that rebuild re-clones transparently, same as any first-ever open.
     */
    const repoMissingResponse = (
      ref?: PrRef,
      ownerRepo?: { owner: string; repo: string },
    ): void => {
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
      sendJson(res, 503, {
        error: "purr's local copy of this PR is gone",
        code: "local-copy-gone",
      });
    };

    // What a change route's admission leaves for its error answer and its end (`serveChange`).
    const change: ChangeRequestState = {
      ref: null,
      servedCtx: undefined,
      servedGeneration: 0,
      scopedGuard: null,
      writeOpContext: null,
      endWriteAdmit: undefined,
      stamp: (served) => {
        stampAccount = served;
      },
      answerAsset,
    };
    try {
      if (earlyError !== null) throw earlyError.error;
      // Every change route, whichever provider serves the change, enters here: the change was
      // classified (and a local one looked up) first, before anything chooses an identity, takes
      // a lease or registers an operation.
      if (prPath && "id" in prPath) {
        return await serveChange(req, res, url, prPath.id, prPath.tail, change);
      }
      const hasBody = ["POST", "PATCH", "PUT", "DELETE"].includes(req.method ?? "");
      let body: unknown = null;
      if (earlyBody && "error" in earlyBody) throw earlyBody.error;
      if (earlyBody) body = earlyBody.body;
      else if (hasBody) body = await readBody(req);
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) {
        const isAuthRoute = url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/");
        try {
          const result = await route(url, body, abandoned.signal, req, res);
          if (res.headersSent || res.writableEnded) return;
          return sendJson(res, 200, result ?? { ok: true });
        } finally {
          if (isAuthRoute) publishIfIdentitiesChanged();
        }
      }
      if (url.pathname.startsWith("/legal/")) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res
            .writeHead(405, {
              allow: "GET, HEAD",
              "content-type": "text/plain; charset=utf-8",
              "x-content-type-options": "nosniff",
            })
            .end("method not allowed");
          return;
        }
        const content = await resolveLegalFile(url.pathname.slice("/legal/".length), legalBase);
        if (content) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(content.byteLength),
            // Legal documents are shown as plain text, never sniffed into
            // anything else, and a newer app version's copies win.
            "x-content-type-options": "nosniff",
            "cache-control": "no-cache",
          });
          res.end(req.method === "HEAD" ? undefined : content);
          return;
        }
        if (url.pathname === "/legal/THIRD_PARTY_NOTICES.md") {
          const hint =
            "The third-party notices are generated by the desktop build: " +
            "bun run build:web && bun run build:desktop:server\n";
          res.writeHead(404, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(Buffer.byteLength(hint)),
            "x-content-type-options": "nosniff",
          });
          res.end(req.method === "HEAD" ? undefined : hint);
          return;
        }
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(Buffer.byteLength("not found")),
          "x-content-type-options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : "not found");
        return;
      }
      const userMatch = req.method === "GET" ? USER_PATH.exec(url.pathname) : null;
      if (userMatch?.[1]) {
        const login = loginOfSegment(userMatch[1]);
        const { status, body: profile } = profileAnswer(login, await userProfile(login));
        return sendJson(res, status, profile);
      }
      const cloneMatch =
        req.method === "GET" || req.method === "POST" ? CLONE_PATH.exec(url.pathname) : null;
      if (cloneMatch?.[1] && cloneMatch[2]) {
        const [, owner, name, deepenTail] = cloneMatch;
        if (!isValidRepoSegment(owner) || !isValidRepoSegment(name)) {
          throw new BadRequest(`invalid repo: ${owner}/${name}`);
        }
        // `GET` reads, `POST …/deepen` and `POST …/cancel` act.
        const action = cloneAction(deepenTail);
        if ((req.method === "POST") !== (action !== null)) {
          return await serveStatic(res, url.pathname, shell, shellPlatform);
        }
        if (!deepen) throw new DeepenDisabledError();
        const ref = { owner: owner.toLowerCase(), repo: name.toLowerCase(), number: 0 };
        const dir = cloneCachePath(ref, account.host().host);
        const repo = `${ref.owner}/${ref.repo}`;
        // 404, never a clone: the cache dir either exists or this repo has
        // never been opened on this machine, and a poll must not create it.
        if (!existsSync(dir)) {
          return sendJson(res, 404, {
            error: `no cached clone for ${repo}`,
            code: "clone_missing",
          });
        }
        // `existsSync` was not enough. A cache SLOT can be a symlink to the
        // user's own clone — a supported layout the janitor explicitly refuses
        // to delete for exactly this reason — and `POST …/deepen` on one would
        // have run a fetch job inside somebody's working repository. Both verbs
        // are gated: purr never reports on, and never touches, a directory it
        // did not create.
        if (!isManagedCloneDir(dir)) {
          return sendJson(res, 409, {
            error: `${repo}'s cache slot is not a clone purr created — purr never downloads history into a directory it does not own`,
            code: "clone_unmanaged",
          });
        }
        if (action === "cancel") return sendJson(res, 200, await deepen.cancel(dir, repo));
        return sendJson(
          res,
          200,
          action === "deepen"
            ? await deepen.ensure(dir, repo, {
                consented: true,
                github: deepenClientOf(ref.owner, ref.repo),
              })
            : await deepen.state(dir, repo),
        );
      }
      if (req.method === "PUT" && RETIRED_UI_STATE_PR_PATH.test(url.pathname)) {
        return sendJson(res, clientOutdatedRefusal.status, {
          error: clientOutdatedRefusal.error,
          code: clientOutdatedRefusal.code,
        });
      }
      const uiStateNamed = uiStatePrLocator(req.method, url.pathname);
      if (uiStateNamed !== null) {
        // Only a locator purr builds becomes a bucket key: the key is the client's handle on
        // the bucket, and a stray spelling would split one PR's state in two.
        const key = uiStateStore.prBucketKey(uiStateNamed);
        if (key === null) throw new BadRequest("invalid PR locator");
        const state = uiStateStore.load(uiStateStore.instanceKey(shell));
        const checked = asUiStatePatch(body);
        const result = uiStateStore.patchPr(state, key, checked.patch);
        uiStateStore.save(state);
        const payload: UiStatePrResult = {
          pr: result.bucket,
          ...rejectedKeys(checked.rejected, result.rejected),
        };
        return sendJson(res, 200, payload);
      }
      const reposMatch =
        req.method === "GET" || req.method === "POST" ? REPOS_PATH.exec(url.pathname) : null;
      if (reposMatch?.[1] && reposMatch[2] && reposMatch[3]) {
        const [, ownerRaw, repoRaw, tail] = reposMatch;
        if (!isValidRepoSegment(ownerRaw) || !isValidRepoSegment(repoRaw)) {
          throw new BadRequest(`invalid repo: ${ownerRaw}/${repoRaw}`);
        }
        const owner = ownerRaw.toLowerCase();
        const repo = repoRaw.toLowerCase();
        const ref = { owner, repo, number: 0 };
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
            const cacheDir = cloneCachePath(ref, account.host().host);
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
                (await git.remoteRepoOf(cwd))?.toLowerCase() === `${owner}/${repo}`
              ) {
                selected = cwd;
              } else {
                for (const saved of store.listSessions(account.host().host)) {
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
        return await serveRepoRead(res, url, req.method, body, {
          owner,
          repo,
          tail,
          select,
          change: githubChangeRef({ owner, repo, number: 0 }),
          producer: repoProducerSessionFor,
          // A global read downloads with a reader of the repository's open PRs.
          deepenWith: () => deepenClientOf(owner, repo),
          rawCache: IMMUTABLE_BYTES_CACHE,
        });
      }
      return await serveStatic(res, url.pathname, shell, shellPlatform);
    } catch (failed) {
      // A scoped read whose binding ended meanwhile answers that, whatever its route failed with.
      const { scopedGuard, servedCtx } = change;
      const thrown = scopedGuard === null ? failed : scopedGuard.settle(failed);
      // A local provider's failure is answered as the error it raised, and is never GitHub's.
      const providerFailed = thrown instanceof LocalProviderError;
      const caught = providerFailed ? thrown.cause : thrown;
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
        const current = owners.get(
          `${change.ref?.owner}/${change.ref?.repo}`,
          change.ref?.number ?? 0,
        );
        return sendStaleEpoch(res, current?.epoch ?? null);
      }
      const isPrRoute = change.ref !== null;
      const scope = routeScopeOf(req, url);
      // A PR route's error names its bound identity, the one its response is stamped with. A
      // request naming only local changes is answered the same way, with nothing of the account.
      const errorAccount = ACCOUNT_FREE.has(res) ? null : stampAccount;
      const curState = errorAccount?.state();
      const login =
        curState?.kind === "signed-in"
          ? curState.principal.login
          : (errorAccount?.lastKnownPrincipal()?.login ?? undefined);
      const accountHost = errorAccount?.host().host;
      const accountSource = curState?.kind === "signed-in" ? curState.source : undefined;
      const samlOwner =
        change.ref && servedCtx
          ? samlOwnerOf(error, change.ref, servedCtx, change.servedGeneration)
          : undefined;

      const resp = responseError(error, {
        accountHost,
        accountSource,
        scope,
        login,
        isPr: isPrRoute,
        oauthClientId: PURR_OAUTH_CLIENT_ID,
        ...(samlOwner ? { samlOwner } : {}),
      });
      const { message, detail } = resp;
      if (error instanceof SnapshotChangedError) {
        return sendJson(res, 409, {
          error: message,
          code: "snapshot-changed",
          snapshotId: error.snapshotId,
        });
      }
      if (error instanceof LocalCopyGoneError || resp.code === "local-copy-gone") {
        return sendJson(res, 503, {
          error:
            error instanceof LocalCopyGoneError
              ? error.message || "purr's local copy of this PR is gone"
              : resp.message,
          code: "local-copy-gone",
        });
      }
      if (error instanceof BusyError) {
        return sendJson(res, 409, { error: message, code: "busy" });
      }
      if (error instanceof CommentConflictError) {
        return sendJson(res, 409, { error: message, code: error.code, current: error.current });
      }
      if (error instanceof DescriptionConflictError) {
        return sendJson(res, 409, {
          error: message,
          code: error.code,
          current: error.current,
          ...(error.stamp ? { stamp: error.stamp } : {}),
        });
      }
      if (error instanceof OutboxConflictError) {
        return sendJson(res, 409, { error: message, code: "outbox-conflict" });
      }
      if (
        error instanceof outbox.OutboxSendingError ||
        error instanceof outbox.OutboxUnreadableError
      ) {
        return sendJson(res, 409, { error: message, code: error.code });
      }
      if (error instanceof CommittedError) {
        return sendJson(res, 500, { error: message, committed: error.committed });
      }
      if (error instanceof OutcomeUnknownError) {
        return sendJson(res, 502, { error: message, code: error.code });
      }
      // A local change's write that is on disk neither committed nor refused: its operation id
      // stays pending, and the change is recovered when it is next owned.
      if (unresolvedInLocalState(error)) {
        return sendJson(res, 503, {
          error: message,
          code: "change_needs_recovery" satisfies WriteRefusalCode,
        });
      }
      // A later write of that change, refused (nothing ran) until the change is recovered.
      if (error instanceof LocalChangeNeedsRecoveryError) {
        return sendJson(res, 503, { error: message, code: error.code });
      }
      if (error instanceof git.RepoMissingError) {
        if (!res.headersSent) {
          const reposMatch = REPOS_PATH.exec(url.pathname);
          const ownerRepo =
            reposMatch?.[1] && reposMatch[2]
              ? { owner: reposMatch[1].toLowerCase(), repo: reposMatch[2].toLowerCase() }
              : undefined;
          return repoMissingResponse(change.ref ?? undefined, ownerRepo);
        }
        return;
      }
      if (error instanceof UnsupportedCapabilityError || error instanceof UnservedOperationError) {
        return sendJson(res, 404, { error: error.message, code: error.code });
      }
      // The provider's artifacts endpoint answered 404/410 (preview off, GHES, not rolled out):
      // its own code, never the route's `unsupported` above (spec §5.8).
      if (error instanceof ArtifactsUnavailableError) {
        return sendJson(res, 404, { error: error.message, code: ARTIFACTS_UNAVAILABLE_CODE });
      }
      if (error instanceof ArtifactVersionGoneError) {
        return sendJson(res, 409, { error: error.message, code: ARTIFACT_VERSION_GONE_CODE });
      }
      if (error instanceof ChangeRefusedError) {
        const { status, code, error: refusedWith } = error.refusal;
        return sendJson(res, status, { error: refusedWith, code });
      }
      // The pull request at the address is not the change written on: a state conflict.
      if (error instanceof PendingReviewElsewhereError) {
        return sendJson(res, 409, { error: message });
      }
      if (error instanceof NotFound || error instanceof MoveNotFoundError) {
        return sendJson(res, 404, { error: message });
      }
      if (error instanceof MoveComparisonPendingError) {
        return sendJson(res, 409, { pending: true });
      }
      // Validation failures FIRST: a BadRequest whose message happens to echo
      // a network-looking string (e.g. user input quoting gh stderr) is still
      // the client's 400, never an offline 503.
      if (
        error instanceof BadRequest ||
        error instanceof review.UnknownParentError ||
        error instanceof LineBeforeInputError ||
        error instanceof LineOutsideDiffError ||
        error instanceof ThreadNotOnChangeError ||
        error instanceof ReviewBodyRefusedError ||
        error instanceof StaleScopeError ||
        error instanceof diffSearch.SearchQueryError ||
        error instanceof attachments.AttachmentError
      ) {
        const badReqCode = error instanceof BadRequest ? error.code : undefined;
        return sendJson(res, 400, {
          error: message,
          detail,
          ...(badReqCode !== undefined && { code: badReqCode }),
        });
      }
      // The merge kill switch: nothing about the request is wrong, this machine
      // just doesn't merge. Before the offline branch, so a `PURR_NO_MERGE`
      // server reports the same 403 whether or not GitHub is reachable.
      if (error instanceof MergeDisabledError) {
        return sendJson(res, 403, { error: message, code: "merge_disabled" });
      }
      // A refused merge — purr's own gate, or GitHub's rejection classified into
      // one of the same codes. 409 (state conflict), never 500: the client
      // refetches the box and keeps the user's edited commit message.
      if (error instanceof MergeRefused) {
        const payload: MergeErrorPayload = {
          error: message,
          code: error.code,
          ...(error.gate !== undefined && { gate: error.gate }),
          ...error.extra,
        };
        return sendJson(res, error.status, payload);
      }
      if (error instanceof UnmanagedCloneError) {
        return sendJson(res, 409, { error: message, code: error.code });
      }
      // GitHub's rate limit, or purr's own budget refusing a call during the
      // cooldown: 429 with when to try again, never a 500 the client would
      // retry at once (it retries only 5xx).
      if (error instanceof RateLimitedError) {
        const resetMs = error.resetAt === undefined ? Number.NaN : Date.parse(error.resetAt);
        if (Number.isFinite(resetMs)) {
          res.setHeader("retry-after", String(Math.max(1, Math.ceil((resetMs - now()) / 1000))));
        }
        return sendJson(res, 429, {
          error: message,
          code: "rate-limited",
          ...(error.resetAt !== undefined && { resetAt: error.resetAt }),
        });
      }
      // Network-shaped failures — a guarded route's fast OfflineError, or a
      // gh/git call that just discovered the network is gone — all map to one
      // 503 with one message, so every "you're offline" toast reads the same.
      if (
        error instanceof OfflineError ||
        isNetworkError(error) ||
        (error instanceof git.GitError && git.isGitNetworkErrorText(error.stderr))
      ) {
        // A local provider's own failure names that provider, and takes nothing offline:
        // GitHub's connection, the outbox and its wording are not that provider's.
        if (thrown instanceof LocalProviderError) {
          const label = providerLabel(thrown.provider);
          return sendJson(res, 503, {
            error: `${label} is unreachable`,
            code: PROVIDER_UNREACHABLE_CODE,
          });
        }
        if (error instanceof git.GitError) {
          connectivity.reportGitHubFailure(new GitHubNetworkError(error.message, { cause: error }));
        }
        return sendJson(res, 503, { error: OFFLINE_MESSAGE, offline: true });
      }
      // Nothing was attempted: a foreground fetch gave up waiting for the
      // clone's lane, which — since that wait is only bounded at all while the
      // job is in its finishing fetch — means exactly that: one negotiation for
      // everything left, which can take a long time. 503 with its own code so
      // the client can say so rather than spin, and `Retry-After`-shaped advice
      // in the message: this WILL work once the download finishes, or
      // immediately if it is stopped.
      //
      // Deliberately verb-NEUTRAL: the same rejection answers an open, a
      // refresh and a second PR of the same repo, and only the client knows
      // which of those the user is looking at (`web/src/api.ts` keeps the
      // `code` for exactly that).
      // Another process owns the PR (spec §2.5): the client names it and
      // keeps the tab; this one is releasing it: read again; no idle PR to
      // release for it: the open waits for a tab to close.
      if (error instanceof OwnedElsewhereError) {
        return sendJson(res, 409, { error: message, code: error.code, owner: error.owner });
      }
      if (error instanceof NotOwnerError) {
        return sendJson(res, 409, { error: message, code: error.code });
      }
      if (error instanceof OwnerBudgetError) {
        return sendJson(res, 503, { error: message, code: error.code });
      }
      // A local change moved and could not be read again yet: never served as current, and
      // nothing was written; the same request may be sent again.
      if (error instanceof LocalSessionStaleError) {
        return sendJson(res, 503, { error: message, code: error.code, retryable: true });
      }
      if (error instanceof OutlineUnavailableError) {
        return sendJson(res, 503, { error: message, code: "outline_unavailable" });
      }
      if (error instanceof LaneBusyError) {
        // The PR's repo, for a client that knows the PR by its locator alone: it watches that
        // repo's clone to retry once the download lets go.
        const busyRepo = change.ref
          ? githubWireRef(account.host().host, change.ref)?.repoPath
          : undefined;
        return sendJson(res, 503, {
          error:
            "This repo's history download is finishing and is using the clone right now — it will be available as soon as that finishes, or stop the download in Settings → Storage.",
          code: "clone_busy",
          ...(busyRepo === undefined ? {} : { repo: busyRepo }),
        });
      }
      // Distinct from the above: this server was started with no storage
      // janitor at all (`StartServerOptions.storage` omitted — every test
      // server, by default). NOT `offline: true` — a client retry after
      // reconnecting would never fix this, and the offline toast is the
      // wrong message for it.
      if (error instanceof StorageDisabledError) {
        return sendJson(res, 503, { error: message });
      }
      // Same shape, its own `code`: the client distinguishes "this server has
      // no janitor" from "this server runs no background downloads", and
      // neither is transient, so neither is `offline: true`.
      if (error instanceof DeepenDisabledError) {
        return sendJson(res, 503, { error: message, code: "deepen_disabled" });
      }
      // The PR (or its ref) is gone: a verdict on what was asked for, not on the
      // connection or the server. A 404 keeps the client from reading it as
      // transient and offering a retry that can never succeed.
      if (isSubjectMissingError(error)) {
        return sendJson(res, 404, bodyOf(resp));
      }
      return sendJson(res, resp.status ?? 500, bodyOf(resp));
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
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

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
  const replayClaims = new Map<string, number>();
  const claimForReplay =
    (host: string) =>
    async (box: outbox.Outbox): Promise<(() => void) | null> => {
      const repo = box.repo.toLowerCase();
      const key = legacyKeyOfSlug(repo, box.number);
      // Taken only for this replay: given back once it settles, so another purr window can
      // open the PR (a held PR answers it `owned_elsewhere`).
      const fresh = owners.get(repo, box.number) === undefined;
      replayClaims.set(key, (replayClaims.get(key) ?? 0) + 1);
      let ledger: Ledger;
      try {
        ledger = await owners.acquire(repo, box.number, host);
      } catch (error) {
        if (
          error instanceof OwnedElsewhereError ||
          error instanceof NotOwnerError ||
          error instanceof OwnerBudgetError
        ) {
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
        const [owner = "", name = ""] = repo.split("/");
        const ref: PrRef = { owner, repo: name, number: box.number };
        const opened = sessions.openRefs().some((other) => legacyKey(other) === legacyKey(ref));
        if (opened || ledger.admitted > 0 || owners.leased(key)) return;
        void owners.release(key);
      };
    };
  const runReplayFor = async (ctx: IdentityContext, only?: { repo: string; number: number }) => {
    if (!connectivity.isOnline()) return;
    const host = ctx.account.host().host;
    await withWriteLease(ctx.account, ctx.github, null, async (gh, lease) => {
      const activeReplayDeps = makeReplayDeps(gh, ctx);
      await outbox.replayAllOutboxes(activeReplayDeps, {
        stateDir: hostStateDir(host),
        currentPrincipal: lease.principal,
        claim: claimForReplay(host),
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
  // A fresh acquisition replays the PR's queued entries: a PR whose owner exited is replayed
  // by the next process to take it, even one that stays online.
  replayAcquired = (ledger, host) => {
    if (replayClaims.has(ledger.key) || !connectivity.isOnline()) return;
    const only = { repo: ledger.repo, number: ledger.number };
    const replayers = outbox.queuedOwnersAt(
      ledger.repo,
      ledger.number,
      hostStateDir(host),
      identities.signedIn,
    );
    for (const owner of replayers) {
      const ctx = replayContextOf(owner);
      if (!ctx) continue;
      void (async () => {
        await ctx.account.ready;
        await runReplayFor(ctx, only);
      })().catch((error: unknown) => {
        console.error(`purr: replaying ${ledger.key}'s outbox failed`, error);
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
    void runReplayFor(ctx);
  };

  const unsubscribeReplay = connectivity.onTransition((online) => {
    if (online) void runReplay();
  });
  // Entries left over from a previous run (the server was killed while
  // offline) replay on startup too — if GitHub is still unreachable, the
  // first dispatch fails, flips the tracker offline, and aborts cleanly.
  if (outbox.outboxCount(hostStateDir(), identities.signedIn) > 0) {
    void runReplay();
  }

  // Intercept server.close to terminate any open SSE streams, poller timers, and in-flight
  // refreshes immediately. In Node.js, server.close() will not fire its callback or "close"
  // event while HTTP responses remain open, so closing active SSE streams allows server
  // shutdown to proceed immediately.
  const rawClose = server.close.bind(server);
  server.close = (callback?: (err?: Error) => void): Server => {
    const conversationsClosed = conversations.close();
    eventBroker.close();
    poller.stop();
    reachController?.dispose();
    deviceFlow.dispose();
    inFlightReviewRefreshes.clear();
    // The PR locks go with the server, released before `callback` runs, so a
    // server started after it (a test's restart, another worktree) owns them.
    return rawClose((err) => {
      void Promise.all([conversationsClosed, owners.closeAll()]).finally(() => {
        stopAccountChanges();
        stopOwnerReleases();
        stopOwnerAcquires();
        callback?.(err);
      });
    });
  };

  // Never leak debounced viewed-sync timers or stale cache maps past the server
  // they were started for (tests close and discard many servers over a run).
  server.on("close", () => {
    serverDisposerScope.dispose();
    deviceFlow.dispose();
    unsubscribeReplay();
    lastCompletedFingerprints.clear();
    rollupRefreshFailing.clear();
    reviewRefreshFailing.clear();
    dispatch.stop();
  });
  // Never leave a git child writing into a cache dir the NEXT purr instance's
  // at-start sweep might rename out from under it (design §3.4.6). NOT the whole
  // story on its own: `close` does not fire while any request is still in
  // flight, so `bin/purr.ts` calls `stopAll` on the signal itself, before this —
  // see `installShutdownHandlers`. This hook still covers every OTHER way a
  // server is stopped (a test's own close, an embedder's).
  if (deepen) server.on("close", () => deepen.stopAll());
  if (storage) server.on("close", () => storage.dispose());
  if (unsubscribeShallowRefresh) server.on("close", unsubscribeShallowRefresh);
  server.on("close", unsubscribeReplay);
  server.on("close", () => void moveService.terminate());
  server.on("close", () => void highlightService.stop());
  server.on("close", () => mergeOps.stop());
  if (reachRefresh) {
    // Last, once every hook it calls exists: it starts refreshing live contexts at once (and
    // does nothing while fewer than two identities can act).
    const controller = createReachController({
      contexts: identities,
      store: identityReach,
      onUpdated: (_userId, ssoOwners, teamsChanged) => {
        publishPrActingUnder(ssoOwners);
        // The "you" set carries the effective teams; clients re-read the auth answer.
        if (teamsChanged) eventBroker.publishAuthChanged();
      },
    });
    reachController = controller;
    server.on("close", () => controller.dispose());
  }
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  mergeOps.start();
  const serverAddress = server.address();
  if (serverAddress === null || typeof serverAddress === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  owners.setPort(serverAddress.port);
  const address = `http://127.0.0.1:${serverAddress.port}`;
  if (initialSession) {
    const session = initialSession;
    console.log(
      `purr — ${terminalSafe(session.repo)}#${session.pr.number}: ${terminalSafe(session.pr.title)}`,
    );
  } else if (refused.message !== undefined) {
    console.log(`purr — ${terminalSafe(refused.message)}`);
  } else {
    console.log("purr — no PR open; pick one in the UI");
  }
  const link = pageLink(address, pageSecret);
  const tellLink =
    showLink ??
    (() => {
      if (shell === "desktop") return;
      console.log("purr — AI features need the link purr shows when it runs in a terminal");
    });
  if (open || !showLink) console.log(`  ${address}`);
  if (open) {
    const removeFile = openInBrowser(link, () => {
      console.log("purr — no browser opened; open purr yourself");
      tellLink(link);
    });
    serverDisposerScope.add(removeFile);
  } else {
    tellLink(link);
  }
  serverPageSecrets.set(server, pageSecret);
  serverSessions.set(server, sessions);
  serverPollers.set(server, poller);
  serverIdentities.set(server, identities);
  serverChangeRoutes.set(
    server,
    Object.entries(changeRoutes).map(([key, entry]) => ({
      key,
      needs: entry.needs ?? [],
      bodyNeeds: entry.bodyNeeds?.capability,
      github: entry.github !== undefined,
      local: entry.local !== undefined,
      offeredWhen: entry.offeredWhen,
    })),
  );
  serverControllerHooks.set(server, {
    boundedAckTokens,
    lastCompletedFingerprints,
    reviewRefreshFailing,
    rollupRefreshFailing,
    inFlightReviewRefreshes,
    pendingReviewWaiters,
  });
  serverSessionIdentities.set(server, {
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
  });
  // The merge-operation reconciler, service, and in-flight set ride along so tests can drive them.
  return Object.assign(server, { mergeOps, mergeService, mergesInFlight });
};
