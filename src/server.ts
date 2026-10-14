import { isDeepStrictEqual } from "node:util";
import { NotOwnerError, publishOn, type Ledger } from "./ledger.ts";
import {
  createPrOwners,
  OwnedElsewhereError,
  OwnerBudgetError,
  type PrOwners,
} from "./prOwners.ts";
import { formatScope } from "@purr/scope";
import {
  dueScopes,
  ensureScope,
  hasProvisionalScopes,
  isSettledScope,
  reresolveScopes,
  settleProvisionalAs,
  resolutionOf,
  knownScopeRevs,
  ensureScopeRevs,
  ensureScopes,
  validateScope,
  defaultScopeDeps,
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

import { assetProxyEntry, isPlainHttps } from "@purr/github-refs";

import * as git from "./git.ts";
import { terminalSafe } from "./terminalText.ts";
import { REPO_MISSING_MESSAGE, responseError } from "./responseErrors.ts";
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
import type { Session } from "./review.ts";
import { ensureSignalScopes } from "./changedSinceReview.ts";
import * as marks from "./marks.ts";
import {
  applyCarryOver,
  applyReviewWrite,
  prefetchWriteDiffs,
  reviewKey,
  undoReviewWrite,
  pushViewedForModeFlip,
  BusyError,
  CommittedError,
  type ReviewWrite,
} from "./reviewWrites.ts";
import type { OperationRegistry } from "./operations.ts";
import { planCarryOver, strandedRevisions } from "./carryOver.ts";
import { computeChecksRollup } from "./checks.ts";
import { deriveMergeBox, headRefIdOf, pullRequestIdOf } from "./mergeBox.ts";
import { classifyMergeError } from "./mergeErrors.ts";
import { deriveLifecycle, deriveReviewState } from "./reviewState.ts";
import { BadRequest, requireCommit, requireRange, requireSince } from "./scope.ts";
import { resolveSince, parseSinceScope } from "./range.ts";
import {
  defaultContext,
  cleanGhMessage,
  isOnePendingReviewError,
  isEmptyReviewError,
  LineOutsideDiffError,
  type GitHub,
  type GitHubContext,
  type MergeBoxWire,
  type PullRequestListItem,
  type PullRequestStatus,
  type AddReviewThreadInput,
} from "./github.ts";
import { defaultConnectivity, isNetworkError, type Connectivity } from "./connectivity.ts";
import * as attachments from "./attachments.ts";
import * as outbox from "./outbox.ts";
import { createReviewPublisher } from "./reviewPublisher.ts";
import { hunkEndsAt } from "./commitAnchor.ts";
import { createMentionableProvider } from "./mentions.ts";
import { loadWellKnownBots } from "./wellKnownBots.ts";
import { createUserProfileProvider, isValidLogin } from "./userProfile.ts";

import * as store from "./state.ts";
import * as uiStateStore from "./uiState.ts";
import type { ViewedChange } from "./viewedSync.ts";
import { getOrCreateAppDispatch, defaultAppDispatch } from "./appDispatch.ts";
import { createScopeDeps } from "./scopeResolver.ts";
import {
  cacheDir as getCacheDir,
  cloneCachePath,
  createOpenFn,
  createSessionManager,
  isKnownAttachmentRepo,
  isManagedCloneDir,
  isValidRepoSegment,
  mergeRecentPrs,
  parsePrRef,
  refKey,
  UnmanagedCloneError,
  type PrRef,
  type SessionEntry,
} from "./sessions.ts";
import { createPrSearcher, createRecentsProvider, parseScopeParam } from "./search.ts";
import {
  HEAD_SCOPE,
  isPrRev,
  prCommitOf,
  parseScope,
  type PrCommitRef,
  type Scope,
} from "@purr/scope";
import { createPrBrowser, parseFilterParam, parseSortParam, parseStateParam } from "./browse.ts";
import { createPrIdentityProvider } from "./prIdentity.ts";
import * as diffSearch from "./diffSearch.ts";
import { createPoller, type PrStatus } from "./poller.ts";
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
import { MoveService, StaleScopeError, MoveNotFoundError } from "./moveService.ts";
import { HighlightService } from "./highlightService.ts";
import { createHighlightSides } from "./highlightSides.ts";
import {
  BOOT_ID,
  EventBroker,
  publishCheckAnnotationsUpdated,
  publishMoveIndexUpdated,
} from "./events.ts";
export { EventBroker, publishCheckAnnotationsUpdated, publishMoveIndexUpdated };
import {
  annotationRollupFor,
  computeCompletedRunsFingerprint,
  createAnnotationsCache,
  hasPendingCheckRun,
  mapCheckSuites,
  selectAnnotationEvidence,
  type AnnotationsCache,
} from "./annotations.ts";
import { scopeCoverage } from "./coverage.ts";
import type {
  AttachmentPayload,
  AttachmentRequest,
  BlamePayload,
  LineBeforePayload,
  BlobPayload,
  BootPayload,
  BrowsePayload,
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
  DisableAutoMergeResultPayload,
  EnableAutoMergeRequestBody,
  EnableAutoMergeResultPayload,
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
  MergeBoxPayload,
  MergeErrorCode,
  MergeErrorPayload,
  MergeRequestBody,
  MergeResultPayload,
  MergeStackInfo,
  MoveComparisonResponse,
  MovesResponse,
  OpenPrResult,
  PresenceBody,
  PrActivityPayload,
  PrIdentitiesPayload,
  PrChecksPayload,
  PrInfo,
  PrStatusPayload,
  RangeViewPayload,
  ReactionContent,
  RecentPr,
  RecentPrsPayload,
  ReviewPayload,
  ReviewedBulkResult,
  ReviewedResult,
  UndoResult,
  SearchResponse,
  SessionPayload,
  Side,
  ScopeBaselineChangedEvent,
  StoragePayload,
  StoragePolicy,
  SubmitEvent,
  SubmitResult,
  SyncStatusPayload,
  UiStateGlobalResult,
  UiStatePayload,
  UiStatePrResult,
  UiStateSessionResult,
  UserProfilePayload,
  HighlightBulkPayload,
  DiffBulkPayload,
  DiffShapePayload,
  MovedSinceReviewPayload,
  WhitespaceModePayload,
  WhitespaceMode,
  DependencyChangesPayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenPayload,
  DependencyScreenRequestItem,
} from "@purr/api-types";
import { cachedDependencyChanges, dependencyChanges } from "./dependencies/changes.ts";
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
import {
  MAX_DIFF_BULK_PATHS,
  MAX_HIGHLIGHT_BULK_SIDES,
  SINGLE_WHILE_PENDING_REFUSAL,
  commentModes,
} from "@purr/api-types";

const WEB_ROOT = fileURLToPath(new URL("../web/dist/", import.meta.url));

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
const GITHUB_ASSET_BUCKETS: ReadonlySet<string> = new Set([
  "github-production-user-asset-6210df.s3.amazonaws.com",
  "github-production-repository-file-5c1aeb.s3.amazonaws.com",
  "github-cloud.s3.amazonaws.com",
]);

/** Where a proxied asset may redirect to. Never github.com itself, so no later hop is a token host. */
export const isAllowedAssetRedirect = (url: URL): boolean =>
  isPlainHttps(url) &&
  (url.hostname.endsWith(".githubusercontent.com") || GITHUB_ASSET_BUCKETS.has(url.hostname));

/** Redirects the asset proxy follows before giving up. */
const MAX_ASSET_REDIRECTS = 5;

/** Maximum allowed asset size (25 MiB) to avoid exhausting memory. */
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

/** Overall timeout (30 seconds) covering the asset fetch and body read. */
const ASSET_TIMEOUT_MS = 30_000;

let assetProxyTimeoutMs = ASSET_TIMEOUT_MS;

/** Test hook to override the asset-proxy timeout. */
export const setAssetProxyTimeoutForTests = (ms: number = ASSET_TIMEOUT_MS): void => {
  assetProxyTimeoutMs = ms;
};

type AssetFailure = { ok: false; status: number; error: string };

type AssetResult =
  | { ok: true; bytes: Buffer; contentType: string; filename: string }
  | AssetFailure;

/** Follows redirects by hand, re-checking each hop; the token goes only on the first. Returns the final response, or why the walk stopped. */
const walkAssetRedirects = async (
  start: URL,
  token: string | null,
  signal: AbortSignal,
): Promise<Response | AssetFailure> => {
  let current = start;
  // Redirects are followed by hand so every hop is checked, and only the
  // first one (github.com/user-attachments) carries the token.
  for (let hop = 0; ; hop++) {
    const headers: Record<string, string> = { "User-Agent": "purr" };
    if (hop === 0 && token) headers["Authorization"] = `Bearer ${token}`;
    const response = await fetch(current.toString(), {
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
  token: string | null,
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

  const walked = await walkAssetRedirects(start, token, signal);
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
 * Thrown by the merge kill switch; mapped to an HTTP 403. Its own class rather
 * than a `BadRequest`: nothing about the REQUEST is wrong — this machine simply
 * refuses to merge, which the client renders as a permanently read-only box
 * rather than an error the user could fix by editing something.
 */
class MergeDisabledError extends Error {
  constructor() {
    super("Merging from purr is disabled on this machine");
  }
}

/**
 * Thrown when purr's own merge gate refuses, or when GitHub's refusal is
 * classified into a code; mapped to an HTTP 409 carrying that code. A 409 and not
 * a 400: the request was well-formed, the PR's STATE is what disagrees — and the
 * distinction is what tells the client to refetch the box rather than to blame
 * the user's input (§4.3).
 */
class MergeRefused extends Error {
  readonly code: MergeErrorCode;
  readonly gate: MergeErrorPayload["gate"] | undefined;

  constructor(code: MergeErrorCode, message: string, gate?: MergeErrorPayload["gate"]) {
    super(message);
    this.code = code;
    this.gate = gate;
  }
}

/**
 * Re-throws a failed merge mutation as the classified refusal the client knows
 * how to recover from — GitHub's own atomic `expectedHeadOid` rejection becomes
 * the SAME `head_moved` code purr's own pre-check produces, so the client has one
 * recovery path rather than two.
 *
 * A network-shaped failure is rethrown UNCHANGED: the catch-all's own
 * `connectivity.isNetworkError` branch owns the offline 503, and every "you're
 * offline" toast in purr reads identically because of it. An unrecognized message
 * becomes a 409 `unknown` carrying GitHub's text verbatim — a merge that GitHub
 * refused is never reported as a purr crash.
 */
const rethrowAsMergeRefusal = (error: unknown): never => {
  const classified = classifyMergeError(error);
  if (classified.code === "offline") throw error;
  throw new MergeRefused(classified.code, classified.message);
};

/**
 * PRs with a merge in flight, keyed by `refKey`. The CLIENT already single-flights
 * merges (`runExclusive(mergeKey)`), but that guard lives inside one browser tab:
 * two purr windows, or a tab plus a `curl`, reach this route with nothing between
 * them. Both would pass the same gate against the same head and both would issue
 * `mergePullRequest` — GitHub's own `expectedHeadOid` makes the second an error
 * rather than a second merge, so this is not a correctness hole so much as a wasted
 * irreversible call and a confusing second answer for the user.
 *
 * A `Set`, not a counter like `Poller.mutating`: that one nests deliberately, and
 * there is no legitimate reason for two merges of one PR to overlap at all.
 */
/** Poll cadence and total budget for the stacked-PR async merge path (§5.4):
 * every 1s for up to 90s, matching `github/gh-stack`'s own client. */
const ASYNC_MERGE_POLL_INTERVAL_MS = 1000;
const ASYNC_MERGE_POLL_BUDGET_MS = 90_000;

/** What a head-branch deletion attempt reports back — never a thrown error. */
interface BranchDeletion {
  deleted: boolean;
  error?: string;
}

/**
 * `deleteRef`, never allowed to throw. Its failures — a protected head branch, an
 * already-deleted ref, missing permission on a fork — are all reported to the
 * caller as `{ deleted: false, error }`, because the caller that matters runs
 * AFTER a merge has already succeeded, and a thrown error there would tell the
 * user their merge failed when it did not (§1.7). The post-merge box's own
 * **Delete branch** button is the retry.
 */
const deleteHeadRef = async (
  refId: string,
  gh: GitHub = defaultContext.github,
): Promise<BranchDeletion> => {
  try {
    await gh.deleteRef(refId);
    return { deleted: true };
  } catch (error) {
    return { deleted: false, error: classifyMergeError(error).message };
  }
};

/**
 * The just-merged half: a no-op unless the user opted in AND the box itself said
 * deletion was on offer AND there is a ref id to delete. Checking the box's own
 * `offered` (rather than only the request's boolean) is what keeps a stale client
 * from asking purr to delete a fork's head, or a head the repo setting is about
 * to remove itself.
 */
const deleteHeadRefAfterMerge = async (
  gate: { box: MergeBoxPayload; wire: MergeBoxWire },
  requested: boolean,
  gh: GitHub = defaultContext.github,
): Promise<BranchDeletion> => {
  const refId = headRefIdOf(gate.wire);
  if (!requested || !gate.box.branchDeletion.offered || refId === null) return { deleted: false };
  return deleteHeadRef(refId, gh);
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
 * Strips leading '/', rejects empty strings, NUL bytes, and '..' path segments.
 */
export const requireRepoPath = (raw: unknown, name = "path"): string => {
  const str = requireString(raw, name);
  const stripped = str.replace(/^\/+/, "");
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

/** The `context` query param on GET /api/diff, defaulting when absent. */
const requireContext = (raw: string | null): number => {
  if (raw === null) return 3;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new BadRequest("context must be a non-negative integer");
  }
  return value;
};

/** The `ws` query param on GET /api/diff: `ws=hide` requests the `-w` variant. */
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
/** The PR's commits with their parents, built once per parent map (a re-read makes a new one). */
const prCommitRefs = new WeakMap<ReadonlyMap<string, ParentEntry>, PrCommitRef[]>();

/** `rev` as a commit oid, else as any object oid; null when the clone can't resolve it. */
const resolveRev = async (dir: string, rev: string): Promise<string | null> =>
  (await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${rev}^{commit}`])))?.trim() ??
  (await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", rev])))?.trim() ??
  null;

const prCommitRefsOf = async (session: Session): Promise<PrCommitRef[]> => {
  const map = await parentMapOf(session);
  let refs = prCommitRefs.get(map);
  if (!refs) {
    refs = [];
    for (const commit of session.pr.commits) {
      refs.push({ oid: commit.oid, parents: (await parentEntryOf(session, commit.oid)).parents });
    }
    prCommitRefs.set(map, refs);
  }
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
  entry: SessionEntry,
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
    // GitHub requires a strictly increasing range; equal start/end is a
    // single-line comment and must be sent without startLine at all.
    if (parsed.startLine >= parsed.line) {
      throw new BadRequest("startLine must be less than line");
    }
  }
  return parsed;
};

/** PATCH review/comments — edit one pending (or own) comment by node id. */
export interface CommentEditBody {
  id: string;
  body: string;
}

export const asCommentEditBody = (body: unknown): CommentEditBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { id: requireString(body.id, "id"), body: requireString(body.body, "body") };
};

export interface DescriptionBody {
  body: string;
}

export const asDescriptionBody = (body: unknown): DescriptionBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (typeof body.body !== "string") throw new BadRequest("expected string property 'body'");
  return { body: body.body };
};

/** DELETE review/comments — delete one comment by node id. */
export interface CommentDeleteBody {
  id: string;
}

export const asCommentDeleteBody = (body: unknown): CommentDeleteBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { id: requireString(body.id, "id") };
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

export const asLoginBody = (body: unknown): LoginBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const login = requireString(body.login, "login");
  if (!isValidLogin(login)) throw new BadRequest("login must be a valid GitHub username");
  return { login };
};

/** A git commit oid: 40 lowercase hex, the shape `expectedHeadOid` must have. */
const GIT_COMMIT_OID = /^[0-9a-f]{40}$/;

/**
 * Bounds on a commit message, well below `MAX_BODY_BYTES` (20MB, sized for
 * attachments). 256 is git's own soft convention for a subject taken generously;
 * 64KB is far more body than any human writes and still nowhere near a payload
 * that could wedge a `gh` argv or a git object. These exist so the ceiling on this
 * route is a COMMIT-shaped number rather than an attachment-shaped one — a 19MB
 * commit body is not a request purr should forward to GitHub to reject.
 */
const MAX_COMMIT_HEADLINE = 256;
const MAX_COMMIT_BODY = 64 * 1024;

/**
 * `POST .../merge`'s body, validated in full BEFORE any connectivity or gate
 * check — the 400-before-503 ordering every other route here follows, for the
 * same reason: a malformed body is wrong whether or not GitHub is reachable.
 *
 * `expectedHeadOid` is required and shape-checked here, so the "merge whatever is
 * at head" request is not merely refused deeper down but unrepresentable at the
 * boundary (`github.mergePullRequest` re-checks it non-empty regardless — two
 * guards, because this is the one irreversible action).
 *
 * A multi-line `commitHeadline` is a 400 rather than something silently
 * truncated: git's own convention is a single subject line, GitHub's input is a
 * single-line field, and quietly reshaping the text the user was shown is exactly
 * the WYSIWYG violation §1.2 exists to prevent. Both message fields are dropped
 * for `REBASE`, whose commits keep their own messages — the mutation ignores them
 * for that method, so sending them would imply an effect that does not exist.
 */
export const asMergeBody = (body: unknown): MergeRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const method = body.method;
  if (method !== "MERGE" && method !== "SQUASH" && method !== "REBASE") {
    throw new BadRequest("method must be MERGE, SQUASH or REBASE");
  }
  const expectedHeadOid = requireString(body.expectedHeadOid, "expectedHeadOid");
  if (!GIT_COMMIT_OID.test(expectedHeadOid)) {
    throw new BadRequest("expectedHeadOid must be a 40-character hex sha");
  }
  const deleteBranch = requireBoolean(body.deleteBranch, "deleteBranch");
  const commitHeadline = optionalString(body.commitHeadline, "commitHeadline");
  if (commitHeadline !== undefined) {
    // `\r` as well as `\n`: a lone CR is a line break to git (and to every
    // terminal that renders the log), so a `\n`-only check let a two-line subject
    // through as "one line". Both, and `\u2028`/`\u2029` for the same reason.
    if (/[\n\r\u2028\u2029]/.test(commitHeadline)) {
      throw new BadRequest("commitHeadline must be a single line");
    }
    // A commit with an empty subject is one git itself will not let you write
    // interactively, and it renders as a blank row forever in every log and blame.
    // Refused for the two methods that HAVE a subject; `REBASE` sends none at all.
    if (method !== "REBASE" && commitHeadline.trim() === "") {
      throw new BadRequest("commitHeadline must not be empty");
    }
    if (commitHeadline.length > MAX_COMMIT_HEADLINE) {
      throw new BadRequest(`commitHeadline must be ${MAX_COMMIT_HEADLINE} characters or fewer`);
    }
  }
  const commitBody = optionalString(body.commitBody, "commitBody");
  if (commitBody !== undefined && commitBody.length > MAX_COMMIT_BODY) {
    throw new BadRequest(`commitBody must be ${MAX_COMMIT_BODY} characters or fewer`);
  }
  return {
    method,
    expectedHeadOid,
    deleteBranch,
    ...(method !== "REBASE" && commitHeadline !== undefined && { commitHeadline }),
    ...(method !== "REBASE" && commitBody !== undefined && { commitBody }),
  };
};

/**
 * `POST .../merge/enable-auto`'s body, validated in full before any connectivity or
 * gate check.
 */
export const asEnableAutoMergeBody = (body: unknown): EnableAutoMergeRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const method = body.method;
  if (method !== "MERGE" && method !== "SQUASH" && method !== "REBASE") {
    throw new BadRequest("method must be MERGE, SQUASH or REBASE");
  }
  const expectedHeadOid = requireString(body.expectedHeadOid, "expectedHeadOid");
  if (!GIT_COMMIT_OID.test(expectedHeadOid)) {
    throw new BadRequest("expectedHeadOid must be a 40-character hex sha");
  }
  const commitHeadline = optionalString(body.commitHeadline, "commitHeadline");
  if (commitHeadline !== undefined) {
    if (/[\n\r\u2028\u2029]/.test(commitHeadline)) {
      throw new BadRequest("commitHeadline must be a single line");
    }
    if (method !== "REBASE" && commitHeadline.trim() === "") {
      throw new BadRequest("commitHeadline must not be empty");
    }
    if (commitHeadline.length > MAX_COMMIT_HEADLINE) {
      throw new BadRequest(`commitHeadline must be ${MAX_COMMIT_HEADLINE} characters or fewer`);
    }
  }
  const commitBody = optionalString(body.commitBody, "commitBody");
  if (commitBody !== undefined && commitBody.length > MAX_COMMIT_BODY) {
    throw new BadRequest(`commitBody must be ${MAX_COMMIT_BODY} characters or fewer`);
  }
  return {
    method,
    expectedHeadOid,
    ...(method !== "REBASE" && commitHeadline !== undefined && { commitHeadline }),
    ...(method !== "REBASE" && commitBody !== undefined && { commitBody }),
  };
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
  "could not resolve to a pullrequest",
  "could not resolve to a repository",
  "could not resolve to a user",
  "no pull requests found",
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
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

const serveStatic = async (
  res: ServerResponse,
  pathname: string,
  shell?: "desktop",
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
      if (shell === "desktop") {
        text = text.replace("<html", '<html data-shell="desktop"');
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

/** The subset of `Session.pr` the client reads. */
const prInfo = (session: Session): PrInfo => ({
  number: session.pr.number,
  title: session.pr.title,
  body: session.pr.body,
  url: session.pr.url,
  author: session.pr.author?.login,
  // Omitted (not set to an explicit `undefined`) when the author isn't a
  // bot — same "no spurious own key" care as `dedupeMentionable` takes.
  ...(session.pr.author?.is_bot ? { authorIsBot: true, authorUrl: session.pr.author.url } : {}),
  baseRefName: session.pr.baseRefName,
  headRefName: session.pr.headRefName,
  isDraft: session.pr.isDraft,
  state: session.pr.state,
  additions: session.pr.additions,
  deletions: session.pr.deletions,
  // Seeds the header's chip/pill with whatever the session build already
  // fetched (`statusCheckRollup`/`reviewRequests`/`latestReviews`/lifecycle
  // fields ride the same `gh pr view` call as everything else in `PrInfo`)
  // — the poller's own `GET checks` (below) refreshes it afterward on its
  // 60s tick without a second `gh` call of its own.
  checks: computeChecksRollup(session.pr.statusCheckRollup),
  review: deriveReviewState({
    reviewRequests: session.pr.reviewRequests,
    latestReviews: session.pr.latestReviews,
    headOid: session.pr.headRefOid,
    reviewDecision: session.pr.reviewDecision,
  }),
  lifecycle: deriveLifecycle({
    state: session.pr.state,
    mergedAt: session.pr.mergedAt,
    mergedBy: session.pr.mergedBy,
    mergeCommit: session.pr.mergeCommit,
    baseRefName: session.pr.baseRefName,
    closedAt: session.pr.closedAt,
  }),
  assignees: (session.pr.assignees ?? []).map((user) => ({ login: user.login })),
});

const sessionPayloadOf = async (
  session: Session,
  commitViewsFn: (mode: WhitespaceMode) => Promise<CommitView[]>,
  mode: WhitespaceMode,
): Promise<Omit<SessionPayload, "stamp">> => {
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
      repo: session.repo,
      base: session.base,
      head: session.head,
      pr: prInfo(session),
      commits,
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
export const recordPendingDiscard = (
  key: string,
  now: number = Date.now(),
  discards: Map<string, number> = defaultAppDispatch.pendingDiscards,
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
  discards: Map<string, number> = defaultAppDispatch.pendingDiscards,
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
  discards: Map<string, number> = defaultAppDispatch.pendingDiscards,
): ReviewPayload =>
  isRecentPendingDiscard(key, now, discards) ? dropStalePendingComments(payload) : payload;

/** Per-PR key for pending-review discard bookkeeping. */
const prKey = (session: Session): string => `${session.repo}#${session.pr.number}`.toLowerCase();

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

const outboxFor = (session: Session): outbox.Outbox | null =>
  outbox.loadOutbox(session.repo, session.pr.number);

/**
 * The offline review payload: the last-known threads (or nothing) with the
 * PR's outbox merged in as `local` comments, flagged `offline` so the UI can
 * say so instead of presenting stale data as fresh.
 */
const offlineReviewPayload = (
  session: Session,
  lastReviews: Map<string, ReviewPayload> = defaultAppDispatch.lastReviewPayloads,
): ReviewPayload => {
  const cached = lastReviews.get(prKey(session)) ?? EMPTY_REVIEW;
  return { ...outbox.mergeOutbox(cached, outboxFor(session)), offline: true };
};

const reviewPayload = async (
  session: Session,
  reconcile = false,
  deps?: {
    github?: GitHub;
    connectivity?: Connectivity;
    lastReviewPayloads?: Map<string, ReviewPayload>;
    pendingDiscards?: Map<string, number>;
  },
): Promise<ReviewPayload> => {
  const gh = deps?.github ?? session.deps?.github ?? defaultContext.github;
  const conn = deps?.connectivity ?? session.deps?.connectivity ?? defaultConnectivity;
  const lastReviews = deps?.lastReviewPayloads ?? defaultAppDispatch.lastReviewPayloads;
  const discards = deps?.pendingDiscards ?? defaultAppDispatch.pendingDiscards;
  // Known-offline: answer from the fallback immediately rather than spending
  // three gh timeouts per read — the poller (and any other gh call) is the
  // reconnect probe that flips this back.
  if (!conn.isOnline()) return offlineReviewPayload(session, lastReviews);
  let payload: ReviewPayload;
  let timelineError: string | undefined;
  try {
    const [pending, threads, conversation, timeline] = await Promise.all([
      gh.getPendingReview(session.repo, session.pr.number),
      gh.listReviewThreads(session.repo, session.pr.number),
      gh.listConversationComments(session.repo, session.pr.number),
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
      gh.listTimeline(session.repo, session.pr.number).catch((error: unknown) => {
        if (isNetworkError(error)) throw error;
        const raw = error instanceof Error ? error.message : String(error);
        timelineError = cleanGhMessage(raw, "could not load timeline");
        return [];
      }),
    ]);
    payload = {
      pending,
      threads,
      conversation,
      timeline,
      ...(timelineError !== undefined ? { timelineError } : {}),
    };
  } catch (error) {
    // The failed gh call has already reported itself (github.ts's seam), so
    // a network failure has flipped the tracker offline by now.
    if (isNetworkError(error)) return offlineReviewPayload(session, lastReviews);
    throw error;
  }
  lastReviews.set(prKey(session), payload);
  const reconciled = reconcile
    ? reconcilePendingComments(payload, prKey(session), undefined, discards)
    : payload;
  // Outbox entries still waiting (a replay in flight, or kept with a
  // syncError) stay visible as local comments even in a fresh online read.
  return outbox.mergeOutbox(reconciled, outboxFor(session));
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
  session: Session,
  fetchReviewPayload: (session: Session) => Promise<ReviewPayload> = reviewPayload,
): Promise<MentionableUser[]> => {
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
    ? [mentionableFrom(prAuthor.login, prAuthor.is_bot, prAuthor.url)]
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
    return [...author, ...commenters.values()];
  } catch {
    return author;
  }
};

/**
 * GitHub's "Could not edit a review with a missing body" quirk (verified
 * live): reviews created without a body permanently reject body edits.
 */
const isMissingBodyQuirk = (error: unknown): boolean => {
  const text = [
    error instanceof Error ? error.message : "",
    isRecord(error) && "stderr" in error ? (stringifyStderr(error.stderr) ?? "") : "",
  ].join(" ");
  return text.includes("missing body");
};

/** `/api/user/:login` — the hovercard route shape, not PR-scoped. */
const USER_PATH = /^\/api\/user\/([^/]+)$/;

/** `/api/pr/:owner/:repo/:number/<tail>` — the PR-scoped route shape. */
const PR_PATH = /^\/api\/pr\/([\w.-]+)\/([\w.-]+)\/(\d+)\/(.+)$/;

/** The most distinct keys ONE strip-wide `?prs=` request will serve —
 * `GET /api/activity` and `GET /api/prs/identity` share it, since they share
 * the parser and the same "the strip is user-driven, but nothing stops a
 * hand-edited query string" reasoning (see the activity route's own doc). The
 * client caps its restored strip at `MAX_RESTORED_TABS` (50), so a real strip
 * never reaches this. */
export const MAX_PR_KEYS = 64;

/**
 * The `?prs=<key,key,…>` convention both strip-wide routes take
 * (`GET /api/activity`, `GET /api/prs/identity`): each key is the client's own
 * `prTabKey` (`owner/repo#number`), so a response entry is looked up by the
 * key that was sent, with no re-parsing on either side.
 *
 * Deduplicated in request order and capped at `MAX_PR_KEYS` — keys past the cap
 * are DROPPED rather than 400'd (a hand-edited or buggy query string should
 * still get an answer for the strip's worth of tabs), while a key that does not
 * parse at all IS a 400: that can only be a client bug, and silently ignoring
 * it would hide it. Exported for direct unit-testing.
 */
export const parsePrKeys = (raw: string | null): { key: string; ref: PrRef }[] => {
  if (!raw) return [];
  const parsed: { key: string; ref: PrRef }[] = [];
  const seen = new Set<string>();
  for (const rawKey of raw.split(",")) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (seen.size > MAX_PR_KEYS) break;
    const ref = parsePrRef(key);
    if (!ref) throw new BadRequest(`invalid PR key: ${key}`);
    parsed.push({ key, ref });
  }
  return parsed;
};

/**
 * `PUT /api/ui-state/pr/:owner/:repo/:number` — durable UI state for one PR.
 * Matched on its own rather than through `PR_PATH`/`parsePrPath`, because
 * every PR-SCOPED route opens a session first (a cold auto-clone: gh + a git
 * fetch, tens of seconds, and impossible offline). Persisting where the user
 * is must be instant and must work with GitHub unreachable, so this route
 * never touches a session — it only writes a JSON bucket.
 */
// `\d{1,9}` rather than `\d+`: the number becomes a bucket KEY, and an
// unbounded run of digits lets `1e21`-scale or 500-digit values in, each
// minting its own permanent entry. Nine digits is far past any real PR.
const UI_STATE_PR_PATH = /^\/api\/ui-state\/pr\/([\w.-]+)\/([\w.-]+)\/([1-9]\d{0,8})$/;

export interface PrPathMatch {
  ref: PrRef;
  tail: string;
}

export const parsePrPath = (pathname: string): PrPathMatch | null => {
  const match = PR_PATH.exec(pathname);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) return null;
  // `..` and leading-`-` segments must never reach path joins or gh argv.
  if (!isValidRepoSegment(match[1]) || !isValidRepoSegment(match[2])) return null;
  return {
    // GitHub names are case-insensitive; canonicalize so case-variant URLs
    // hit the same session and the same state file.
    ref: { owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), number: Number(match[3]) },
    tail: match[4],
  };
};

export interface StartServerOptions {
  /** The PR to pre-open at launch; omit to start sessionless. */
  initial?: PrRef | null;
  port?: number;
  open?: boolean;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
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
   * slow-but-real poll cycle could hold `mergesInFlight` for well over 90s
   * while `sleep` alone stayed inside budget. Tests inject a fake `now`
   * alongside `sleep` so the budget-exhaustion path is exercised without a
   * real 90-second wait.
   */
  now?: () => number;
  /** Custom session opener; defaults to defaultOpen. Used by route tests. */
  openFn?: (ref: PrRef, ledger: Ledger, previous?: Session) => Session | Promise<Session>;
  /** Dependency insight service; defaults to production service with disk caching. */
  dependencyInsight?: InsightService;
  /** Injected GitHub client; defaults to the module-level default client. */
  github?: GitHub;
  /** Injected connectivity tracker; defaults to the module-level default tracker. */
  connectivity?: Connectivity;
  /** Injected GitHub context ({ github, connectivity }). */
  context?: GitHubContext;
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
  op?: { ops: OperationRegistry; id: string },
) => unknown;

interface OpenBody {
  ref: string;
}

/** `PUT /api/presence`'s body: a window id, its update counter, and its PR keys. */
export const asPresenceBody = (body: unknown): PresenceBody => {
  if (!isRecord(body)) throw new BadRequest("expected { window, seq, prs }");
  const { window, seq, prs } = body;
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
  return { window, seq, prs };
};

const asOpenBody = (body: unknown): OpenBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { ref: requireString(body.ref, "ref") };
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
 * Validates a POST /api/attachments body. The repo is validated with the same
 * segment rules PR paths use — it reaches gh argv, so `..` and leading-`-`
 * segments must never get through. Exported for direct unit-testing.
 */
export const asAttachmentBody = (body: unknown): AttachmentRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const repo = requireString(body.repo, "repo");
  const [owner, name, ...rest] = repo.split("/");
  if (
    !owner ||
    !name ||
    rest.length > 0 ||
    !isValidRepoSegment(owner) ||
    !isValidRepoSegment(name)
  ) {
    throw new BadRequest("repo must be owner/name");
  }
  return {
    repo,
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
 * Saved purr sessions plus the cwd repo's open PRs, scoped by gh's base-repo
 * resolution (upstream over origin), so fork clones list the base repo's PRs.
 * gh being unauthenticated or offline degrades to saved sessions only. The
 * gh calls are async — this runs on request paths, where a synchronous gh
 * exec would stall every other request for its duration.
 */
const recentPrs = async (gh: GitHub = defaultContext.github): Promise<RecentPr[]> => {
  const cwdRepo = await gh.currentRepoOrNull();
  let openPrs: PullRequestListItem[] = [];
  if (cwdRepo) {
    try {
      openPrs = await gh.listPullRequests();
    } catch {
      // degrade to saved sessions
    }
  }
  return mergeRecentPrs(store.listSessions(), cwdRepo, openPrs);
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
export const statusBaseline = (session: Session): PrStatus => ({
  headOid: session.pr.headRefOid,
  updatedAt: session.pr.updatedAt,
  checks: computeChecksRollup(session.pr.statusCheckRollup),
  review: deriveReviewState({
    reviewRequests: session.pr.reviewRequests,
    latestReviews: session.pr.latestReviews,
    headOid: session.pr.headRefOid,
    reviewDecision: session.pr.reviewDecision,
  }),
  lifecycle: deriveLifecycle({
    state: session.pr.state,
    mergedAt: session.pr.mergedAt,
    mergedBy: session.pr.mergedBy,
    mergeCommit: session.pr.mergeCommit,
    baseRefName: session.pr.baseRefName,
    closedAt: session.pr.closedAt,
  }),
  prState: session.pr.state,
  isDraft: session.pr.isDraft,
  // Seeds `PrActivityPayload.title` from the moment a session is built, so a
  // tracked tab's card/label has a live title before the first poll tick.
  // Absent (not an explicit `undefined`) when the session has no title to give
  // — the same "no spurious own key" care every optional field here takes.
  ...(session.pr.title ? { title: session.pr.title } : {}),
  assignees: (session.pr.assignees ?? []).map((user) => ({ login: user.login })),
  // Absent, never `""`: `diffStatus` only compares `baseRefName` when BOTH
  // sides are defined, and an empty string is "defined" — a session or a
  // `gh` that answered nothing here would otherwise fabricate a
  // `retarget "" → main` on the very first poll tick.
  ...(session.pr.baseRefName ? { baseRefName: session.pr.baseRefName } : {}),
});

/**
 * Everything one `gh pr view --json <PR_STATUS_FIELDS>` observation piggybacks
 * onto the poller besides the two drift fields (`headOid`/`updatedAt`) — the
 * exact shape `Poller.acknowledgeOwnUpdate`'s `extra` takes. The poll loop
 * (`fetchStatus`) and every mutation's own refetch both map through this: they
 * used to build the same object twice, so each new piggybacked field
 * (mergeability, most recently) was two edits with a silent-drift failure mode
 * if only one landed. Deliberately excludes `headOid`, which
 * `acknowledgeOwnUpdate` must NOT overwrite — see its contract in poller.ts.
 * Exported for direct unit-testing of the mapping's null→absent handling.
 *
 * `mergeStateStatus`/`mergeable` are `X | null` on the wire but ABSENT here when
 * null: `PrChecksPayload`'s contract is "absent means the poller has nothing to
 * say, fall back", and a `null` GitHub sent for a PR it hasn't computed
 * mergeability for yet means exactly that.
 */
export const pollObservationFrom = (
  status: PullRequestStatus,
): Omit<PrStatus, "headOid" | "updatedAt"> => ({
  checks: computeChecksRollup(status.statusCheckRollup),
  review: deriveReviewState({
    reviewRequests: status.reviewRequests,
    latestReviews: status.latestReviews,
    headOid: status.headRefOid,
    reviewDecision: status.reviewDecision,
  }),
  lifecycle: deriveLifecycle({
    state: status.state,
    mergedAt: status.mergedAt,
    mergedBy: status.mergedBy,
    mergeCommit: status.mergeCommit,
    baseRefName: status.baseRefName,
    closedAt: status.closedAt,
  }),
  prState: status.state,
  isDraft: status.isDraft,
  assignees: (status.assignees ?? []).map((user) => ({ login: user.login })),
  // Absent, never `""`: a `gh` (or fixture) that didn't answer `title` must
  // leave the tracked title alone rather than blanking an open tab's label.
  ...(status.title === undefined || status.title === "" ? {} : { title: status.title }),
  ...(status.mergeStateStatus !== null && { mergeStateStatus: status.mergeStateStatus }),
  ...(status.mergeable !== null && { mergeable: status.mergeable }),
  // Absent, never `""` — same reason as `statusBaseline` above: an empty
  // answer must read as "nothing to say", not as a base branch named "".
  ...(status.baseRefName ? { baseRefName: status.baseRefName } : {}),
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
const withStackTrunkLifecycle = (
  checksPayload: PrChecksPayload,
  stack: MergeStackInfo | null,
): PrChecksPayload =>
  stack === null || checksPayload.lifecycle.merged === null
    ? checksPayload
    : {
        ...checksPayload,
        lifecycle: {
          ...checksPayload.lifecycle,
          merged: { ...checksPayload.lifecycle.merged, into: stack.baseRefName },
        },
      };

/** The key a server's last-announced completed-run fingerprint is stored under, per PR and commit. */
const fingerprintKey = (ref: PrRef, commit: string): string => `${refKey(ref)}@${commit}`;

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
  "GET shape": ["query.commit"],
  "POST diff/bulk": ["body.commit"],
  "GET moves": ["query.commit"],
  "GET moves/compare": ["query.commit"],
  "GET moves/since-review": [],
  "GET range": ["query.since", "query.from+to"],
  "GET annotations": ["query.scope"],
  "GET dependencies": ["query.scope"],
  "GET line-history": ["query.scope"],
  "GET marks": ["query.scope"],
  "GET search": ["query.scope"],
  "POST marks": ["body.scope"],
  "POST marks/batch": ["body.scope"],
  "POST reviewed": ["body.commit"],
  "POST reviewed/bulk": ["body.commit"],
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
const olderReviewsInFlight = new WeakMap<Session, Promise<boolean>>();

/**
 * Every page fetched so far, this session — shared across every request,
 * concurrent or sequential, so the `MAX_OLDER_REVIEW_PAGES` cap is a TOTAL
 * budget per session rather than one per caller. Once it is spent, further
 * pages are refused with no network at all.
 */
const olderReviewPagesFetched = new WeakMap<Session, number>();

const dependenciesCache = new WeakMap<
  Session,
  Map<
    string,
    Promise<{ items: DependencyChangeItem[]; notes: { path: string | null; message: string }[] }>
  >
>();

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
const pageOlderReviews = (
  session: Session,
  before: string,
  gh: GitHub = session.deps?.github ?? defaultContext.github,
): Promise<boolean> => {
  const existing = olderReviewsInFlight.get(session);
  if (existing) return existing;
  const fetched = olderReviewPagesFetched.get(session) ?? 0;
  if (fetched >= MAX_OLDER_REVIEW_PAGES) return Promise.resolve(false);
  const run = (async (): Promise<boolean> => {
    let older: { commits: string[]; before: string | null };
    try {
      older = await gh.olderReviewCommits(session.repo, session.pr.number, before);
    } catch {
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
  deps: ScopeDeps = defaultScopeDeps,
  gh: GitHub = session.deps?.github ?? defaultContext.github,
): Promise<void> => {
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
        if (typeof before !== "string" || !deps.isOnline()) break;
        if (!(await pageOlderReviews(session, before, gh))) break;
      }
      if (!known()) continue;
    } else {
      try {
        validateScope(session, scope);
      } catch {
        continue;
      }
    }
    scopes.push(scope);
  }
  await ensureScopes(session, scopes, deps);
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
  session: Session,
  resolved: ResolvedScope,
): ScopeBaselineChangedEvent => {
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
const reconciles = new WeakMap<Session, Promise<boolean>>();
const historyCompletedSessions = new WeakSet<Session>();

/** Resolves true when a scope's baseline moved, so the caller drops the
 * session's served views (the commit rows carry merge-commit baselines). */
export const reconcileScopes = (
  session: Session,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: ScopeBaselineChangedEvent) => void,
  deps: ScopeDeps = defaultScopeDeps,
): Promise<boolean> => {
  const previous = reconciles.get(session) ?? Promise.resolve(false);
  const next = previous
    .catch(() => false)
    .then(() => reconcileOnce(session, historyComplete, publish, deps));
  reconciles.set(session, next);
  const clear = (): void => {
    if (reconciles.get(session) === next) reconciles.delete(session);
  };
  next.then(clear, clear);
  return next;
};

const reconcileOnce = async (
  session: Session,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: ScopeBaselineChangedEvent) => void,
  deps: ScopeDeps,
): Promise<boolean> => {
  if (
    session.dir &&
    !historyCompletedSessions.has(session) &&
    (await historyComplete(session.dir))
  ) {
    historyCompletedSessions.add(session);
    await publishOn(session, () => {
      advanceHistoryGeneration(session);
    });
  }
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
    if (moved.length > 0) await review.invalidateCommitShapes(session);
    for (const resolved of moved) publish(scopeChangedEvent(session, resolved));
  }
  // A since R that couldn't load and is due again (back online, or past the
  // fetch cooldown), whoever's review it is: retried, and the client told.
  for (const scope of dueScopes(session, deps)) {
    const before = await resolvedScope(session, scope);
    const after = await ensureScope(session, scope, deps);
    if (resolutionOf(after) !== resolutionOf(before)) {
      moved.push(after);
      publish(scopeChangedEvent(session, after));
    }
  }
  const last = session.lastReview;
  if (!last) return moved.length > 0;
  const since: Scope = { kind: "since", oid: last.reviewedOid };
  const cached = isSettledScope(session, since, deps);
  const refreshed = moved.some((r) => formatScope(r.scope) === formatScope(since));
  if (cached && !refreshed) return moved.length > 0;
  const rebuilt = await review.lastReviewPayloadFor(
    session,
    { oid: last.reviewedOid, submittedAt: last.submittedAt, state: last.state },
    last.baseChanged,
    deps,
  );
  if (!isDeepStrictEqual(rebuilt, session.lastReview)) {
    await publishOn(session, () => {
      session.lastReview = rebuilt;
    });
  }
  const changed =
    rebuilt.baseline !== last.baseline || rebuilt.baselineReason !== last.baselineReason;
  if (changed && !refreshed)
    publish(scopeChangedEvent(session, await resolvedScope(session, since)));
  return moved.length > 0;
};

export const resolveShallowScopes = async (
  sessions: readonly Session[],
  dir: string,
  publish: (event: ScopeBaselineChangedEvent) => void,
  onMoved: (session: Session) => void = () => {},
  deps: ScopeDeps = defaultScopeDeps,
): Promise<void> => {
  for (const session of sessions) {
    if (session.dir !== dir) continue;
    if (await reconcileScopes(session, () => true, publish, deps)) onMoved(session);
  }
};

/** The revisions a revision-only read names (`rev`, `from`, `to`) — since R/T among them get re-ensured. */
const revParamsOf = (url: URL): string[] =>
  ["rev", "from", "to"].flatMap((name) => {
    const value = url.searchParams.get(name);
    return value ? [value] : [];
  });

/** Module-level registry exposing session managers for test use without mutating Server objects. */
const serverSessions = new WeakMap<Server, import("./sessions.ts").SessionManager>();
const serverPollers = new WeakMap<Server, import("./poller.ts").Poller>();

/** Returns the SessionManager instance for a running server (for test use only). */
export const sessionsOf = (server: Server): import("./sessions.ts").SessionManager | undefined =>
  serverSessions.get(server);

/** Returns the Poller instance for a running server (for test use only). */
export const pollerOf = (server: Server): import("./poller.ts").Poller | undefined =>
  serverPollers.get(server);

const runWithOp = async <T extends { committed: number }>(
  op: { ops: OperationRegistry; id: string } | undefined,
  fn: () => Promise<T>,
): Promise<T> => {
  if (!op) return await fn();
  try {
    const result = await fn();
    op.ops.commit(op.id, result.committed);
    return result;
  } catch (error) {
    if (error instanceof CommittedError) {
      op.ops.commit(op.id, error.committed);
    } else {
      op.ops.refuse(op.id);
    }
    throw error;
  }
};

export const startServer = async ({
  initial = null,
  port = 0,
  open = true,
  shell,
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
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  openFn: explicitOpenFn,
  github: explicitGithub,
  connectivity: explicitConnectivity,
  context: explicitContext,
}: StartServerOptions): Promise<Server> => {
  mkdirSync(store.stateDir(), { recursive: true });
  loadWhitespaceMode();
  const isDefaultContext = !explicitGithub && !explicitConnectivity && !explicitContext;
  const connectivity = explicitConnectivity ?? explicitContext?.connectivity ?? defaultConnectivity;
  const github = explicitGithub ?? explicitContext?.github ?? defaultContext.github;
  const dispatch = isDefaultContext
    ? defaultAppDispatch
    : getOrCreateAppDispatch(github, connectivity);
  const pendingDiscards = dispatch.pendingDiscards;
  const mergesInFlight = dispatch.mergesInFlight;
  const lastReviewPayloads = dispatch.lastReviewPayloads;
  const viewedSyncInstance = dispatch.viewedSync;
  const baseChangeDeps = dispatch.baseChangeDeps;
  const scopeDeps = createScopeDeps({ connectivity });
  const requireOnline = (): void => {
    if (!connectivity.isOnline()) throw new OfflineError();
  };
  const getReviewPayload = (s: Session, reconcile = false) =>
    reviewPayload(s, reconcile, { github, connectivity, lastReviewPayloads, pendingDiscards });
  const getOfflineReviewPayload = (s: Session) => offlineReviewPayload(s, lastReviewPayloads);

  const dependencyInsight =
    explicitDependencyInsight ??
    createInsightService({
      outbound: createOutbound({ fetch: globalThis.fetch, now: () => Date.now() }),
      cache: createTtlCache({ now: () => Date.now(), dir: join(getCacheDir(), "dependencies") }),
      now: () => Date.now(),
    });
  const annotationsCache = explicitAnnotationsCache ?? createAnnotationsCache();
  const eventBroker = explicitEventBroker ?? new EventBroker();
  // Publish through THIS server's broker rather than the module-level fan-out, so an
  // event never reaches a different server's clients. Several servers share one process
  // in the test suite, and cross-server bleed there is a debugging tax we have already paid.
  const moveService =
    explicitMoveService ??
    new MoveService({ publish: (event) => eventBroker.publishMoveIndexUpdated(event) });
  const highlightService = explicitHighlightService ?? new HighlightService();
  const highlightSides = createHighlightSides(highlightService);
  const useSessionCache = sessionCacheOption ?? storage !== undefined;
  // The cap-only post-clone sweep (design §3) only exists to wire up when a
  // janitor was actually handed in — `createOpenFn()` with no argument (the
  // default `defaultOpen` inside sessions.ts) is exactly today's behavior.
  const owners = explicitOwners ?? createPrOwners();
  const sessions = createSessionManager(
    explicitOpenFn ??
      (storage || deepen || !isDefaultContext
        ? createOpenFn({
            ...(storage ? { onCloneComplete: (dir: string) => storage.onCloneComplete(dir) } : {}),
            ...(deepen ? { deepen, historyPolicy: effectiveHistoryPolicy } : {}),
            ...(cloneRemoteUrl ? { cloneRemoteUrl } : {}),
            github,
            connectivity,
            viewedSync: viewedSyncInstance,
            baseChangeDeps,
          })
        : undefined),
    useSessionCache
      ? {
          load: (ref, ledger) => sessionCache.loadSession(ref, ledger),
          save: (ref, s) => sessionCache.saveSession(ref, s),
          delete: (ref) => sessionCache.deleteSession(ref),
        }
      : undefined,
    owners,
    {
      github,
      connectivity,
      viewedSync: viewedSyncInstance,
      baseChangeDeps,
    },
  );
  // A released PR drops its session here (spec §2.5 step 3): the next
  // request acquires it again.
  const stopOwnerReleases = owners.onRelease((ledger) => {
    const [owner = "", repo = ""] = ledger.repo.toLowerCase().split("/");
    const ref: PrRef = { owner, repo, number: ledger.number };
    sessions.drop(ref);
    lastReviewPayloads.delete(refKey(ref));
  });
  const stopOwnerAcquires = owners.onAcquire((ledger) => {
    const [owner = "", repo = ""] = ledger.repo.toLowerCase().split("/");
    ledger.onPublish((stamp) => {
      eventBroker.publishReviewPublished({
        owner,
        repo,
        number: ledger.number,
        stamp,
      });
    });
  });
  // Storage's own methods read this reference lazily (at call time), so
  // attaching it here — before `sessions.open` can run for the very first
  // time, below — is enough for both the routes and
  // `src/launch.ts#launchWeb`'s later, deferred `storage.sweep()` to see a
  // real protected set (storage.ts's own `createStorageJanitor` doc
  // explains why attachment can't happen any earlier than this).
  storage?.attachSessions(sessions);

  // Design 2026-09-24 §5: a shallow clone's since baselines are provisional
  // until its history completes, then every open session on that clone
  // re-resolves and the client is told. `completedHistories` lets every later
  // request reconcile a session the notification missed (one still opening
  // when it fired) without asking git on every request.
  const completedHistories = new Set<string>();
  const historyComplete = async (dir: string): Promise<boolean> =>
    completedHistories.has(dir) && !(await git.depthLimited(dir));
  const publishScopeChanged = (event: ScopeBaselineChangedEvent): void =>
    eventBroker.publishScopeBaselineChanged(event);
  /**
   * What every PR request needs from the since resolver before its handler
   * reads it from the cache: the session reconciled with its clone, every
   * since scope the request names resolved, and every since R/T it names
   * directly present again (regenerated or re-fetched after a gc).
   */
  const prepareScopes = async (
    ref: PrRef,
    session: Session,
    url: URL,
    body: unknown,
    route: string,
  ): Promise<RequestScopes> => {
    try {
      if (await reconcileScopes(session, historyComplete, publishScopeChanged, scopeDeps))
        sessions.invalidateViews(ref);
    } catch (error) {
      if (error instanceof git.RepoMissingError) throw error;
      console.error(
        `purr: since baseline reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const params = routeScopeParams(route);
    await ensureScopesForRequest(session, url, body, params, scopeDeps, github);
    await ensureScopeRevs(session, revParamsOf(url), scopeDeps);
    // The changed-since signal maps each group into its since view, which
    // must be resolved before a handler reads the signal.
    await ensureSignalScopes(session, scopeDeps);
    return requestScopes(session, url, body, params);
  };
  const unsubscribeShallowRefresh = deepen?.onComplete((dir) => {
    completedHistories.add(dir);
    const refOf = new Map<Session, PrRef>();
    for (const ref of sessions.openRefs()) {
      const session = sessions.peek?.(ref);
      if (session) refOf.set(session, ref);
    }
    const onMoved = (session: Session): void => {
      const ref = refOf.get(session);
      if (ref) sessions.invalidateViews(ref);
    };
    void resolveShallowScopes(
      [...refOf.keys()],
      dir,
      publishScopeChanged,
      onMoved,
      scopeDeps,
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
  /** PRs whose background review refresh is failing — the log fires once per streak, like the poller's. */
  const reviewRefreshFailing = new Set<string>();

  const seedFingerprints = (ref: PrRef, session: Session): void => {
    const headKey = fingerprintKey(ref, session.head);
    if (!lastCompletedFingerprints.has(headKey)) {
      lastCompletedFingerprints.set(
        headKey,
        computeCompletedRunsFingerprint(computeChecksRollup(session.pr.statusCheckRollup).checks),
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
  const carryOverSeen = new WeakSet<Session>();
  /** Per clone, the carry-over queued or running there: one at a time per clone. */
  const carryOverLanes = new Map<string, Promise<void>>();
  /** Whether `session` is still the one `ref` serves: a rebuild replaces it. */
  const isLiveSession = (ref: PrRef, session: Session): boolean =>
    sessions.peek ? sessions.peek(ref) === session : true;

  /** Plans and writes one carry-over, then tells the client (rebase carry-over spec §2). */
  const runCarryOver = async (ref: PrRef, session: Session): Promise<void> => {
    if (!session.dir || !isLiveSession(ref, session)) return;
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
      await carryOverOn(ref, session);
    } finally {
      end();
    }
  };

  const carryOverOn = async (ref: PrRef, session: Session): Promise<void> => {
    const env = {
      online: connectivity.isOnline(),
      shallow: await git.isShallowRepository(session.dir),
    };
    const plan = await planCarryOver(session, env);
    if (plan === null || !isLiveSession(ref, session)) return;
    const result = await applyCarryOver(session, plan);
    if (!result.changed) return;
    pushImplicitViewed(session, ref, result.headChanges);
    eventBroker.publishReviewRecordsUpdated({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  };

  /**
   * Schedules a carry-over for a freshly built session holding stranded
   * records. Off the request path: it starts after the current request has
   * answered, with the records as they are, and waits for any carry-over
   * already running in the same clone.
   */
  const startCarryOver = (ref: PrRef, session: Session): void => {
    if (carryOverSeen.has(session)) return;
    carryOverSeen.add(session);
    const dir = session.dir;
    if (!dir) return;
    const lane = (carryOverLanes.get(dir) ?? Promise.resolve())
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        // Nothing stranded (the common case): no carry-over to plan.
        if ((await strandedRevisions(session)).length === 0) return;
        await runCarryOver(ref, session);
      })
      .catch((error: unknown) => {
        console.error(`purr: carrying review across the rewrite of ${refKey(ref)} failed`, error);
      });
    carryOverLanes.set(dir, lane);
    void lane.finally(() => {
      if (carryOverLanes.get(dir) === lane) carryOverLanes.delete(dir);
    });
  };

  const poller = createPoller({
    fetchStatus: async (ref) => {
      const status = await github.pullRequestStatusFor(`${ref.owner}/${ref.repo}`, ref.number);
      return {
        headOid: status.headRefOid,
        updatedAt: status.updatedAt,
        ...pollObservationFrom(status),
      };
    },
    onPoll: async (ref, prev, next) => {
      // Publishes when a commit's completed-run set moved since last seen (or,
      // unseen, since `previous`) — the one place a freshness event is decided.
      const publishIfChanged = (commit: string, checks: CheckStatusPayload[], previous: string) => {
        const key = fingerprintKey(ref, commit);
        const fingerprint = computeCompletedRunsFingerprint(checks);
        if (fingerprint === (lastCompletedFingerprints.get(key) ?? previous)) {
          lastCompletedFingerprints.set(key, fingerprint);
          return;
        }
        lastCompletedFingerprints.set(key, fingerprint);
        eventBroker.publishCheckAnnotationsUpdated({
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
          commit,
        });
      };

      // The head, from the poller's own rollup.
      publishIfChanged(
        next.headOid,
        next.checks?.checks ?? [],
        prev.headOid === next.headOid
          ? computeCompletedRunsFingerprint(prev.checks?.checks ?? [])
          : "",
      );

      // Every other commit: its rollup was read when the session was built, so a
      // run still going then (a previous head's CI, right after a push) would
      // never be seen. Re-read — one call — only while such a run exists.
      const session = sessions.peek?.(ref);
      if (!session?.commitChecks || !hasPendingCheckRun(session.commitChecks)) return;
      try {
        const oldMap = session.commitChecks;
        const freshMap = await github.commitChecksRollups(session.repo, session.pr.number);
        session.commitChecks = freshMap;
        sessions.invalidateViews(ref);
        for (const [commit, items] of freshMap) {
          publishIfChanged(
            commit,
            computeChecksRollup(items ?? []).checks,
            computeCompletedRunsFingerprint(computeChecksRollup(oldMap.get(commit) ?? []).checks),
          );
        }
        rollupRefreshFailing.delete(refKey(ref));
      } catch (error) {
        // Retried on the next tick. Logged once per failure streak: a
        // persistent error must not silently freeze per-commit annotations.
        if (!rollupRefreshFailing.has(refKey(ref))) {
          rollupRefreshFailing.add(refKey(ref));
          console.error(
            `purr: refreshing per-commit checks failed for ${refKey(ref)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },
    onDiff: (ref) => {
      const entry = sessions.peekEntry(ref);
      if (entry) {
        entry.reviewPayloadStale = true;
        entry.reviewStaleGen = (entry.reviewStaleGen ?? 0) + 1;
        eventBroker.publishReviewChanged({
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
        });
      }
    },
  });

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
  const acknowledgeOwnUpdate = async (ref: PrRef): Promise<void> => {
    try {
      const status = await github.pullRequestStatusFor(`${ref.owner}/${ref.repo}`, ref.number);
      // The same refetch already carries fresh checks/review/lifecycle/
      // mergeability fields (see `PullRequestStatus`) — piggybacking their
      // recompute here means the header's chip/pill update immediately after any
      // of purr's own mutations (a merge included: this is what flips the status
      // chip to "merged" inside the own-mutation window, with no self-toast),
      // not just on the next 60s poll tick. `pollObservationFrom` is the SAME
      // mapping the poll loop uses, so the two can never drift.
      poller.acknowledgeOwnUpdate(ref, status.updatedAt, pollObservationFrom(status));
    } catch {
      // best-effort; see the comment above.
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
   * `Poller.beginOwnMutation`'s own doc for the ring-purge this pairs with.
   */
  const withOwnMutation = async <T>(ref: PrRef, mutate: () => Promise<T>): Promise<T> => {
    poller.beginOwnMutation(ref);
    try {
      return await mutate();
    } finally {
      poller.endOwnMutation(ref);
    }
  };

  /**
   * Steps 4 and 5 of the merge gate chain (§4.2), against ONE fresh read.
   *
   * Every refusal here is a 409 with a code, never a 500: the request was
   * well-formed and it is the PR's state that disagrees, which is what tells the
   * client to refetch the box rather than to blame the user's input. The order —
   * gate, then method, then queue, then head — is the order the messages are
   * useful in: telling someone their head moved when the PR is also `BLOCKED`
   * sends them to fix the wrong thing.
   */
  const readMergeGate = async (
    session: Session,
    ref: PrRef,
    input: MergeRequestBody,
  ): Promise<{ box: MergeBoxPayload; wire: MergeBoxWire }> => {
    const wire = await github.mergeBoxFor(session.repo, session.pr.number, session.pr.baseRefName);
    const box = deriveMergeBox(wire, poller.checks(ref), { mergeDisabled: false });
    const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };
    if (!box.canMerge) {
      throw new MergeRefused(
        "not_mergeable",
        `this pull request is not in a mergeable state (${box.gate})`,
        gate,
      );
    }
    if (!box.methods.includes(input.method)) {
      throw new MergeRefused(
        "method_not_allowed",
        `${input.method.toLowerCase()} merges are not allowed on this repository`,
        gate,
      );
    }
    // A stacked PR (§5.4) merges through the async endpoint, which ACCEPTS a
    // queued base via `merge_action: "merge_queue"` rather than refusing —
    // see the async path in `POST merge` below. Only a non-stacked PR's
    // queue is refused here, matching the legacy mutation's own limit.
    if (box.queue !== null && box.stack === null) {
      throw new MergeRefused(
        "merge_queue",
        `this branch must be merged via the merge queue on ${box.baseRefName}`,
        gate,
      );
    }
    // Deliberately compared against THIS read's head, not the poller's, which can
    // be a whole poll interval stale (§3.3). GitHub's atomic check is still the
    // guarantee; this only saves a wasted call and gives purr's own wording.
    if (box.headRefOid !== input.expectedHeadOid) {
      throw new MergeRefused(
        "head_moved",
        "new commits landed on this pull request — review them, then merge",
        gate,
      );
    }
    return { box, wire };
  };

  /**
   * Fresh read and gate check for enabling auto-merge.
   */
  const readAutoMergeGate = async (
    session: Session,
    ref: PrRef,
    input: EnableAutoMergeRequestBody,
  ): Promise<{ box: MergeBoxPayload; wire: MergeBoxWire }> => {
    const wire = await github.mergeBoxFor(session.repo, session.pr.number, session.pr.baseRefName);
    const box = deriveMergeBox(wire, poller.checks(ref), { mergeDisabled: false });
    const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };
    if (box.prState !== "OPEN") {
      throw new MergeRefused(
        "not_mergeable",
        `this pull request is not open (${box.prState.toLowerCase()})`,
        gate,
      );
    }
    if (box.isDraft) {
      throw new MergeRefused("not_mergeable", "draft pull requests cannot be auto-merged", gate);
    }
    if (box.gate === "dirty") {
      throw new MergeRefused(
        "not_mergeable",
        "this branch has conflicts that must be resolved",
        gate,
      );
    }
    if (!box.autoMergeAllowed) {
      throw new MergeRefused("not_mergeable", "auto-merge is not allowed on this repository", gate);
    }
    if (box.stack !== null) {
      throw new MergeRefused(
        "not_mergeable",
        "auto-merge is not supported for stacked pull requests",
        gate,
      );
    }
    if (!box.viewerCanEnableAutoMerge) {
      throw new MergeRefused("forbidden", "you do not have permission to enable auto-merge", gate);
    }
    if (box.autoMerge !== null) {
      throw new MergeRefused(
        "not_mergeable",
        "auto-merge is already enabled on this pull request",
        gate,
      );
    }
    if (!box.methods.includes(input.method)) {
      throw new MergeRefused(
        "method_not_allowed",
        `${input.method.toLowerCase()} merges are not allowed on this repository`,
        gate,
      );
    }
    if (box.queue !== null) {
      throw new MergeRefused(
        "merge_queue",
        `this branch must be merged via the merge queue on ${box.baseRefName}`,
        gate,
      );
    }
    if (box.headRefOid !== input.expectedHeadOid) {
      throw new MergeRefused(
        "head_moved",
        "new commits landed on this pull request — review them, then enable auto-merge",
        gate,
      );
    }
    return { box, wire };
  };

  /**
   * The async merge path for a stacked PR (§5.4). GitHub rejects the legacy
   * `mergePullRequest` mutation for any PR that is part of a stack, so
   * `POST merge` routes here instead whenever the fresh gate read's own
   * `box.stack` is non-null. Submits via `github.mergeStackAsync` (which
   * reuses a 409's existing uuid on purr's behalf — see its own doc), then
   * polls `github.asyncMergeResult` every `ASYNC_MERGE_POLL_INTERVAL_MS` up
   * to `ASYNC_MERGE_POLL_BUDGET_MS` total.
   *
   * `merged`, `enqueued`, and a `pending` the budget ran out on are ALL
   * success responses: `pending` is explicitly not an error (the box's own
   * polling and the lifecycle poller pick up the eventual outcome), and
   * `enqueued` is terminal success — the merge queue owns it now, same as
   * `github/gh-stack` treats it. Only `failed` (or a submit/poll call that
   * never got a response at all) is a refusal, routed through
   * `classifyMergeError` exactly like the legacy path's own failures.
   *
   * Never attempts branch deletion: `gate.box.branchDeletion.offered` is
   * already `false` for a stack (`deriveMergeBox`, §5.4), so
   * `deleteHeadRefAfterMerge`'s own check already skips it — nothing
   * stack-specific needs to be threaded through that function.
   */
  const mergeStackedAsync = async (
    session: Session,
    ref: PrRef,
    gate: { box: MergeBoxPayload; wire: MergeBoxWire },
    input: MergeRequestBody,
  ): Promise<MergeResultPayload> => {
    const mergeAction = gate.box.queue !== null ? "merge_queue" : "direct_merge";
    return withOwnMutation(ref, async () => {
      let outcome = await github
        .mergeStackAsync(session.repo, session.pr.number, {
          method: input.method,
          expectedHeadOid: input.expectedHeadOid,
          mergeAction,
        })
        .catch(rethrowAsMergeRefusal);
      // A DEADLINE, not a sleep counter: each poll also spawns a `gh api`
      // child process, whose own latency counts against the budget too — see
      // `StartServerOptions.now`'s doc.
      const deadline = now() + ASYNC_MERGE_POLL_BUDGET_MS;
      while (outcome.status === "pending" && outcome.uuid !== undefined && now() < deadline) {
        await sleep(ASYNC_MERGE_POLL_INTERVAL_MS);
        // oxlint-disable-next-line no-await-in-loop -- sequential polling of ONE async
        // request is the point: each poll must observe the PREVIOUS one's answer.
        outcome = await github
          .asyncMergeResult(session.repo, session.pr.number, outcome.uuid)
          .catch(rethrowAsMergeRefusal);
      }
      if (outcome.status === "failed") {
        const classified = classifyMergeError(
          new Error(outcome.message ?? "the stack merge failed"),
        );
        throw new MergeRefused(classified.code, classified.message);
      }
      await acknowledgeOwnUpdate(ref);
      return {
        checks: withStackTrunkLifecycle(poller.checks(ref), gate.box.stack),
        mergeCommitOid: outcome.sha ?? null,
        branchDeleted: false,
        async: {
          status: outcome.status,
          ...(outcome.uuid !== undefined && { uuid: outcome.uuid }),
        },
      };
    });
  };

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
  const pushImplicitViewed = (
    session: Session,
    ref: PrRef,
    changes: ViewedChange[],
    skipIfAlreadyPushed?: boolean,
  ): void => {
    if (changes.length === 0) return;
    viewedSyncInstance
      .queueViewedChanges(refKey(ref), session.pr.id, changes, {
        sessionHeadOid: session.pr.headRefOid,
        fetchHeadOid: () => poller.currentHeadOid(ref),
        ...(skipIfAlreadyPushed ? { skipIfAlreadyPushed } : {}),
      })
      .catch(() => {});
  };

  // Per-login 10-minute cache — a hovercard hover fires this fetch on
  // intent-delay, and the same author's card can be re-opened many times in
  // one review session.
  const userProfile = createUserProfileProvider({ fetch: github.getUserProfile });

  // The authenticated login, resolved at most once per process: `courtOf`
  // needs it, `BootPayload.viewer` hands it to the client for free. Cached
  // only on a NON-null answer — an unauthenticated/offline `null` is not
  // memoized, so re-authenticating (or reconnecting) mid-run is noticed by
  // the next boot/browse request rather than wedged until a restart.
  let viewerLoginPromise: Promise<string | null> | null = null;
  // A synchronous snapshot for `createPrSearcher`'s `viewerKey` (search.ts),
  // which is called PER REQUEST and cannot await — it reads whatever this
  // holds at that moment, defaulting to search.ts's own "@me" until the
  // FIRST lazy lookup below (triggered by a route, never eagerly at server
  // start — see `viewerLogin`'s own doc, F1/Round 2) resolves, then tracking
  // the real login (or reverting to "@me" if a later lookup comes back
  // null, e.g. `gh auth logout`).
  let viewerLoginSync: string | null = null;
  // When a null result may be retried (ms epoch), or null while no backoff is
  // active. Without this, every request that finds no cached promise — every
  // one, once a lookup has failed once, since a null result resets the
  // promise below — re-spawns the `gh` call, into a window that may still be
  // closed (F1: probed at 3 requests -> 3 viewer spawns). Prefers the shared
  // budget's own `resetAt` when THIS failure closed the bucket (a rate
  // limit); a fixed short backoff otherwise (unauthenticated/offline, which
  // the budget knows nothing about and reports no `resetAt` for).
  let viewerLoginRetryAt: number | null = null;
  const VIEWER_LOGIN_BACKOFF_MS = 60_000;
  const viewerLogin = (): Promise<string | null> => {
    if (
      viewerLoginPromise === null &&
      viewerLoginRetryAt !== null &&
      Date.now() < viewerLoginRetryAt
    ) {
      return Promise.resolve(null);
    }
    viewerLoginPromise ??= github.getViewerLogin().then((login) => {
      viewerLoginSync = login;
      if (login === null) {
        viewerLoginPromise = null;
        const budgetResetAt = github.budget.snapshot("graphql").resetAt;
        const resetAtMs = budgetResetAt === null ? NaN : Date.parse(budgetResetAt);
        viewerLoginRetryAt = Number.isNaN(resetAtMs)
          ? Date.now() + VIEWER_LOGIN_BACKOFF_MS
          : resetAtMs;
      } else {
        viewerLoginRetryAt = null;
      }
      return login;
    });
    return viewerLoginPromise;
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
  const cachedRecents = createRecentsProvider(() => recentPrs(github));

  const searchPrs = createPrSearcher({
    recents: cachedRecents,
    // The `yours` tier's cache key gains this so a `gh auth switch` mid-run
    // cannot serve one account's open PRs to another (search.ts's own doc).
    viewerKey: () => viewerLoginSync ?? "@me",
    // ONE GraphQL call per remote tier, in the 5000/hr GraphQL bucket rather
    // than the 30/min REST search bucket the 403 came from. Failures are NOT
    // swallowed here: the searcher classifies them (rate limit vs offline vs
    // error) to decide whether anything may retry.
    remote: async (request) => {
      const { rows, total } = await github.searchPrs(request);
      return { prs: rows, total };
    },
    budget: github.budget,
    connectivity,
    isOnline: connectivity.isOnline,
  });

  // The dashboard's own fetcher — same `github.searchPrs`, same budget, but
  // no local tiers and no per-keystroke coalescing (every fetch here is a
  // deliberate click, never a typed character). See src/browse.ts.
  const browsePrs = createPrBrowser({
    remote: (request) => github.searchPrs(request),
    budget: github.budget,
  });

  // The tab strip's boot batch (`GET /api/prs/identity`): ONE gh call for every
  // open tab, one budget reservation whatever N is, with the saved review-state
  // titles as the offline floor. See src/prIdentity.ts.
  const prIdentities = createPrIdentityProvider({
    remote: (refs) => github.pullRequestIdentities(refs),
    saved: (ref) => store.savedIdentity(`${ref.owner}/${ref.repo}`, ref.number),
    budget: github.budget,
  });

  // Per-(PR,query) 5-minute cache: the @-autocomplete popup fires on every
  // typed fragment, and gh's mentionableUsers round-trip is too slow to pay
  // per keystroke.
  const mentionable = createMentionableProvider<Session>({
    key: (session) => `${session.repo}#${session.pr.number}`,
    participants: (s) => mentionParticipants(s, getReviewPayload),
    remote: (session, query) => github.listMentionableUsers(session.repo, query),
    // Well-known GitHub Apps (`@copilot`, `@claude`, `@dependabot`…) — always
    // offered, since neither `mentionParticipants` (only sees bots that have
    // ALREADY acted on this PR) nor `listMentionableUsers` (GitHub's own
    // `mentionableUsers` connection resolves `User` nodes only, never `Bot`)
    // can ever surface one that hasn't. See `src/wellKnownBots.ts`.
    alwaysAvailable: loadWellKnownBots,
  });
  // Pre-opening before listen keeps today's behavior: a broken PR ref fails
  // the launch rather than a later request. A PR another window owns (or no
  // room for it) is not broken: the launch goes on, and the tab says why.
  const refused: { message?: string } = {};
  const initialEntry = initial
    ? await sessions.open(initial).catch((error: unknown) => {
        if (error instanceof OwnedElsewhereError || error instanceof OwnerBudgetError) {
          refused.message = error.message;
          return null;
        }
        throw error;
      })
    : null;
  if (initial && initialEntry) {
    seedFingerprints(initial, initialEntry.session);
    startCarryOver(initial, initialEntry.session);
  }

  /**
   * Serializes, per PR, everything that looks up and may CREATE the viewer's
   * pending review, so two concurrent writers never both see "none" and race
   * to create one (GitHub 422s the loser). Only `getOrCreatePendingReview`
   * takes it.
   */
  const pendingReviewLocks = new Map<string, Promise<unknown>>();
  const withPendingReviewLock = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = pendingReviewLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    const settled = next.catch(() => undefined);
    pendingReviewLocks.set(key, settled);
    void settled.then(() => {
      if (pendingReviewLocks.get(key) === settled) pendingReviewLocks.delete(key);
    });
    return next;
  };

  /**
   * The viewer's pending review on a PR: the existing one, or the one
   * `create` makes (returning its id) — `create` null means "don't create"
   * (`id` null then). THE one place purr creates a pending review: under the
   * per-PR lock, and a create that still loses to a review another client
   * started since the lookup (422 "one pending review") returns that review
   * instead of failing. `created` says which happened: a create may carry
   * content (a comment at an earlier commit, a body) that an existing review
   * still needs added.
   */
  const getOrCreatePendingReview = (
    repo: string,
    number: number,
    create: (() => Promise<string>) | null,
  ): Promise<{ id: string | null; body: string; created: boolean }> =>
    withPendingReviewLock(`${repo}#${number}`, async () => {
      const pending = await github.getPendingReview(repo, number);
      if (pending) return { ...pending, created: false };
      if (!create) return { id: null, body: "", created: false };
      try {
        return { id: await create(), body: "", created: true };
      } catch (error) {
        if (!isOnePendingReviewError(error)) throw error;
        const raced = await github.getPendingReview(repo, number);
        if (!raced) throw error;
        return { ...raced, created: false };
      }
    });

  /**
   * Single-flight per PR for the plain get-or-create: concurrent posts share
   * one lookup instead of queueing one each behind the lock. Entries clear
   * on settle so later calls re-check freshly (e.g. after a discard).
   */
  const pendingEnsures = new Map<string, Promise<string>>();
  const ensurePendingReviewFor = (
    repo: string,
    number: number,
    pullRequestId: string,
  ): Promise<string> => {
    const key = `${repo}#${number}`;
    const inFlight = pendingEnsures.get(key);
    if (inFlight) return inFlight;
    const promise = getOrCreatePendingReview(
      repo,
      number,
      async () => (await github.createPendingReview(pullRequestId)).id,
    )
      .then(({ id }) => {
        if (id === null) throw new Error("no pending review was created");
        return id;
      })
      .finally(() => pendingEnsures.delete(key));
    pendingEnsures.set(key, promise);
    return promise;
  };
  const ensurePendingReview = (session: Session): Promise<string> =>
    ensurePendingReviewFor(session.repo, session.pr.number, session.pr.id);

  /**
   * Adds one comment to the viewer's pending review — the one path both the
   * online route and the outbox replay take. With no pending review yet, a
   * LINE comment starts the review AND its thread in one mutation, so a line
   * GitHub refuses (`github.LineOutsideDiffError`) leaves no empty pending
   * review behind. A FILE comment can't ride that mutation
   * (`DraftPullRequestReviewThread` has no `subjectType`), so it
   * gets-or-creates the review first.
   */
  const addPendingReviewComment = async (
    repo: string,
    number: number,
    pullRequestId: string,
    input: AddReviewThreadInput,
  ): Promise<void> => {
    if (input.subjectType === "FILE") {
      await github.addReviewThread(
        await ensurePendingReviewFor(repo, number, pullRequestId),
        input,
      );
      return;
    }
    const pending = await getOrCreatePendingReview(repo, number, () =>
      github.createPendingReviewWithThread(pullRequestId, input),
    );
    if (pending.created) return;
    if (pending.id === null) throw new Error("no pending review was created");
    await github.addReviewThread(pending.id, input);
  };

  /**
   * A review (not single) comment at an earlier PR commit — see
   * src/commitAnchor.ts. With no pending review yet, REST create-review
   * starts one AT the commit, ranges included. Joining an existing one has
   * only the deprecated position-based mutation: single lines only (the
   * shared `commentModes` rule), and the position is checked against
   * GitHub's returned `diffHunk` — a mismatch would be a comment on the wrong
   * line, so it is withdrawn and reported.
   */
  const addReviewCommentAtCommit = async (
    session: Session,
    commit: string,
    input: outbox.OutboxCommentInput & { subjectType: "LINE" },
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
    const pending = await getOrCreatePendingReview(session.repo, session.pr.number, () =>
      github.createPendingReviewAtCommit(session.repo, session.pr.number, commit, lineInput),
    );
    if (pending.created || pending.id === null) return;
    const pendingId = pending.id;
    const refusal = commentModes({
      atCommit: true,
      range: startLine !== undefined,
      pendingReview: true,
    }).review;
    if (refusal !== null) throw new BadRequest(refusal);
    const at = await review.commitDiffPosition(session, commit, path, side, line);
    if (!at) {
      throw new BadRequest(
        `line ${line} is not part of this pull request's diff at ${commit.slice(0, 7)}`,
      );
    }
    const posted = await github.addReviewCommentAtCommit(pendingId, {
      commitId: commit,
      path,
      position: at.position,
      body,
    });
    if (hunkEndsAt(posted.diffHunk, side, line, at.row)) return;
    try {
      await github.deleteReviewComment(posted.id);
    } catch {
      throw new Error(
        "GitHub put this comment on a different line than the one you chose, and purr couldn't take it back — delete it from your pending review before submitting.",
      );
    }
    throw new Error(
      "GitHub put this comment on a different line than the one you chose, so purr took it back.",
    );
  };

  /** After purr publishes a review GitHub records (see `src/reviewPublisher.ts`). */
  const reviewPublished = createReviewPublisher({
    served: (ref) => sessions.peek?.(ref),
    reread: review.rereadLastReview,
    publish: (event) => eventBroker.publishLastReviewChanged(event),
  });

  /**
   * The outbox replay dispatches through the SAME gh mutations the online
   * routes use — `addPendingReviewComment` included, so a replayed comment
   * shares the per-PR pending-review lock with any concurrent online post.
   */
  const replayDeps: outbox.ReplayDeps = {
    addReviewComment: addPendingReviewComment,
    addSingleComment: (repo, number, commitId, input) =>
      github.createSingleComment(repo, number, commitId, input),
    replyToThread: (threadId, text) => github.replyToThread(threadId, text),
    addConversationComment: (pullRequestId, text) =>
      github.addConversationComment(pullRequestId, text),
    // A synced single comment or reply is a submitted review on GitHub.
    onReviewPublished: async (repo, number) => {
      const [owner = "", name = ""] = repo.split("/");
      const ref = { owner, repo: name, number };
      const served = sessions.peek?.(ref);
      if (served) await reviewPublished(ref, served);
    },
  };

  /**
   * Accepts one comment-ish mutation into the PR's outbox and answers with
   * the offline payload (last-known threads + the outbox as local comments)
   * — the same shape a successful online mutation returns, so the client
   * needs no special casing beyond the `local` markers.
   */
  const acceptIntoOutbox = (session: Session, entry: outbox.OutboxEntryInput): ReviewPayload => {
    outbox.addEntry(session.repo, session.pr.number, session.pr.id, entry);
    return getOfflineReviewPayload(session);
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
    if (!deepen || !session.clone?.managed || session.clone.history !== "shallow") return;
    if (effectiveHistoryPolicy() !== "on-demand") return;
    deepen.ensure(session.dir, session.repo).catch((error: unknown) => {
      console.error(
        `purr: starting the history download failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const updateReviewPayload = async (
    entry: SessionEntry,
    ref: PrRef,
    reconcile = false,
  ): Promise<ReviewPayload> => {
    const readSeq = ++entry.reviewReadSeq;
    const genAtStart = entry.reviewStaleGen;
    const payload = await getReviewPayload(entry.session, reconcile);
    if (readSeq < entry.reviewAdoptedSeq) {
      return payload;
    }
    if (!payload.offline) {
      entry.reviewAdoptedSeq = readSeq;
      entry.reviewPayload = payload;
      if (useSessionCache) {
        sessionCache.saveReviewPayload(ref, payload);
      }
      if (entry.reviewStaleGen === genAtStart) {
        entry.reviewPayloadStale = false;
      }
    }
    return payload;
  };

  const inFlightReviewRefreshes = new Map<string, Promise<void>>();

  const triggerBackgroundReviewRefresh = (entry: SessionEntry, ref: PrRef): void => {
    if (!connectivity.isOnline()) return;
    const key = refKey(ref);
    if (inFlightReviewRefreshes.has(key)) return;

    const promise = (async () => {
      try {
        await updateReviewPayload(entry, ref, true);
        reviewRefreshFailing.delete(key);
        eventBroker.publishReviewChanged({
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
        });
      } catch (error) {
        entry.reviewPayloadStale = true;
        if (!reviewRefreshFailing.has(key)) {
          reviewRefreshFailing.add(key);
          console.error(
            `purr: background review refresh failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        inFlightReviewRefreshes.delete(key);
      }
    })();

    inFlightReviewRefreshes.set(key, promise);
  };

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
    // The prefetch warms what the write reads; applyReviewWrite runs one write
    // of the PR at a time and does its own staleness check once it holds its
    // turn. The state is the one every session of the PR shares, so a write a
    // Refresh overtook is in the session it swapped in.
    await marks.prepareUntilStable(entry.session, () => prefetchWriteDiffs(entry.session, write));
    const { response, headChanges } = await applyReviewWrite(entry.session, write);
    if (headChanges.length > 0) pushImplicitViewed(entry.session, ref, headChanges);
    return response;
  };

  const handleMarksBatch = async (
    entry: SessionEntry,
    ref: PrRef,
    batch: MarkBatchRequest,
  ): Promise<MarkBatchResponse> =>
    await runReviewWrite(entry, ref, {
      scope: batch.scope ?? HEAD_SCOPE,
      expectedBase: batch.expectedBase,
      expectedHead: batch.expectedHead,
      changes: batch.changes ?? [],
      ...(batch.files ? { files: batch.files } : {}),
      ...(batch.names ? { names: batch.names } : {}),
      mode: batch.mode,
    });

  const prRoutes: Record<string, PrRouteHandler> = {
    "GET session": async (entry): Promise<SessionPayload> => {
      const mode = currentWhitespaceMode();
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
      return { ...value, stamp };
    },

    "GET commit-checks": async (entry): Promise<CommitChecksPayload> =>
      review.commitChecksPayload(entry.session),

    "GET diff": ({ session }, ref, url, body, scopes) =>
      review.diffFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        path: url.searchParams.get("path")
          ? requireRepoPath(url.searchParams.get("path"))
          : undefined,
        context: requireContext(url.searchParams.get("context")),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      }),

    // Every file's change regions and line lengths for a scope: the folder
    // view's estimate of how tall never-rendered sections render.
    "GET shape": ({ session }, ref, url, body, scopes): Promise<DiffShapePayload> =>
      review.shapeFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      }),

    // Many files' diffs in one request (the idle prefetch's batch): for each
    // path exactly what GET diff?path= answers, from one git diff.
    "POST diff/bulk": async (entry, ref, url, body, scopes): Promise<DiffBulkPayload> => {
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
      return {
        diffs: await review.diffsFor(entry.session, {
          scope: scopeFor(entry.session, scopes, "body.commit"),
          paths,
          context,
          ignoreWhitespace: body.ws === "hide",
        }),
      };
    },

    "GET moves": async ({ session }, ref, url, body, scopes): Promise<MovesResponse> => {
      const { left: base, right: head } = scopeFor(session, scopes, "query.commit");
      return await moveService.getMoves({
        repoDir: session.dir,
        baseRev: base,
        headRev: head,
        // The service cannot infer this: it sees a directory, not a pull request. Without
        // it the published event carries number 0, which no client will ever match.
        prRef: { owner: ref.owner, repo: ref.repo, number: ref.number },
        // The client's own spelling: it matches abbreviated since events by it.
        scopeParam: scopes.raw["query.commit"] ?? "head",
      });
    },

    "GET moves/compare": async (
      { session },
      ref,
      url,
      body,
      scopes,
    ): Promise<MoveComparisonResponse> => {
      const id = url.searchParams.get("id");
      const base = url.searchParams.get("base");
      const head = url.searchParams.get("head");
      if (!id || !base || !head) {
        throw new BadRequest("id, base, and head query parameters are required");
      }
      const { left: baseRev, right: headRev } = scopeFor(session, scopes, "query.commit");
      return await moveService.getMoveComparison({
        repoDir: session.dir,
        baseRev,
        headRev,
        id,
        expectedBase: base,
        expectedHead: head,
      });
    },

    "GET moves/since-review": ({ session }): Promise<MovedSinceReviewPayload> =>
      movedSinceReview(session, moveService),

    "GET moves/since-review/compare": async (
      { session },
      ref,
      url,
    ): Promise<MoveComparisonResponse> => {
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

    // One route for both multi-commit scopes: `?from=&to=` is the rail's
    // commit span (`from^..to`), `?since=` the last-review anchor
    // (`since..head`, exclusive) — same payload, same client-side cache.
    "GET range": async (entry, ref, url, body, scopes): Promise<RangeViewPayload> => {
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
            currentScopes = await prepareScopes(ref, preparedSession, url, body, "GET range");
            continue;
          }
          throw error;
        }
      }
      throw new Error("retry limit reached");
    },

    "GET blame": async (entry, ref, url): Promise<BlamePayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      ensureHistoryOnDemand(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const isAll = url.searchParams.get("all") === "true";
      let from: number;
      let to: number;
      if (isAll) {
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
    },

    // How one blob's line numbers map onto another's — what the client uses
    // to place a review thread (anchored to a line of a specific blob) onto a
    // diff whose sides are OTHER blobs (a commit scope, a range, a since
    // scope, or head for an outdated thread). Both revs are validated like
    // blame's: a thread's `originalCommit` that a force-push removed from the
    // PR is rejected here, and the client treats that thread as unplaceable
    // rather than guessing.
    "GET linemap": async (entry, ref, url): Promise<LineMapPayload> =>
      review.lineMapFor(entry.session, {
        fromRev: await requireKnownRev(entry.session, url.searchParams.get("from")),
        fromPath: await requireKnownPath(entry, url.searchParams.get("fromPath")),
        toRev: await requireKnownRev(entry.session, url.searchParams.get("to")),
        toPath: await requireKnownPath(entry, url.searchParams.get("toPath")),
      }),

    // A slice of one blob's lines — the synthetic context rows the diff pane
    // splices in around a review thread whose placed line the context setting
    // (or `-w`) left out of the rendered hunks. Same validation as blame's:
    // a PR rev (or `<oid>^`), a PR path, a bounded 1-based range.
    "GET lines": async (entry, ref, url): Promise<BlobLinesPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const { from, to } = requireLineRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
      );
      return review.blobLinesFor(entry.session, { rev, path, from, to });
    },

    // One blob's syntax highlighting, whole-file and per line (see
    // src/highlightService.ts). Same validation as `lines`: a PR rev, a PR
    // path. Generated, binary, unsupported and oversized files answer
    // `lines: null`; the diff never waits for this.
    "GET highlight": async (entry, ref, url): Promise<HighlightPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const [side] = await highlightSides.highlight(entry.session.dir, [{ rev, path }]);
      if (!side) throw new NotFound(`file not found: ${path} at ${rev}`);
      return side;
    },

    // Many sides in one request (the idle prefetch's batch), validated as the
    // GET validates one.
    "POST highlight/bulk": async (entry, ref, url, body): Promise<HighlightBulkPayload> => {
      if (!isRecord(body) || !Array.isArray(body.sides)) {
        throw new BadRequest("expected { sides: [{ rev, path }] }");
      }
      if (body.sides.length > MAX_HIGHLIGHT_BULK_SIDES) {
        throw new BadRequest(`at most ${MAX_HIGHLIGHT_BULK_SIDES} sides per request`);
      }
      const sides: { rev: string; path: string }[] = [];
      for (const side of body.sides as unknown[]) {
        if (!isRecord(side)) throw new BadRequest("each side must be { rev, path }");
        sides.push({
          rev: await requireKnownRev(entry.session, requireString(side.rev, "rev")),
          path: await requireKnownPath(entry, requireString(side.path, "path")),
        });
      }
      return { sides: await highlightSides.highlight(entry.session.dir, sides) };
    },

    "GET history": async (entry, ref, url): Promise<HistoryPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      ensureHistoryOnDemand(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      try {
        return await review.historyFor(entry.session, path, rev);
      } catch (error) {
        if (error instanceof git.HistoryError) throw new BadRequest(error.message);
        throw error;
      }
    },

    "GET blob": async (entry, ref, url): Promise<BlobPayload> => {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(entry.session.dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const blob = await git.fileBlobAt(resolved, path, entry.session.dir);
      if (!blob) throw new NotFound(`file not found: ${path} at ${rev}`);
      return {
        owner: ref.owner,
        repo: ref.repo,
        rev,
        oid: resolved,
        path,
        content: blob.content,
        lines: blob.lines,
        totalLines: blob.totalLines,
        binary: blob.binary,
        size: blob.size,
      };
    },

    "GET commit": async (entry, ref, url): Promise<CommitDetailPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      return review.commitDetailFor(
        entry.session.dir,
        resolved,
        ref.owner,
        ref.repo,
        url.searchParams.get("parent"),
      );
    },

    "GET commit/next": async (entry, _ref, url): Promise<NextCommitPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      // Toward the PR's head.
      return { next: await review.commitAfter(entry.session.dir, resolved, entry.session.head) };
    },

    "GET commit/diff": async (entry, _ref, url): Promise<DiffResponse> => {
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
      return review.commitDiffFor(entry.session.dir, resolved, {
        path,
        context,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
    },

    "GET search": ({ session }, ref, url, body, scopes): Promise<SearchResponse> =>
      diffSearch.runSearch(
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
      ),

    "POST reviewed": async (entry, ref, url, body, scopes, op): Promise<ReviewedResult> => {
      return runWithOp(op, async () => {
        const { path, commit, reviewed, expectedHead, mode } = asReviewedBody(body);
        const response = await runReviewWrite(entry, ref, {
          scope: commit ?? HEAD_SCOPE,
          expectedHead,
          changes: [],
          files: [{ path, reviewed }],
          mode,
        });
        const file = response.files[0];
        return {
          path: file?.path ?? path,
          reviewed: file?.reviewed ?? false,
          headChanged: file?.headChanged ?? false,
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
        };
      });
    },

    "POST reviewed/bulk": async (
      entry,
      ref,
      url,
      body,
      scopes,
      op,
    ): Promise<ReviewedBulkResult> => {
      return runWithOp(op, async () => {
        const { paths, commit, reviewed, expectedHead, mode } = asReviewedBulkBody(body);
        const response = await runReviewWrite(entry, ref, {
          scope: commit ?? HEAD_SCOPE,
          expectedHead,
          changes: [],
          files: paths.map((path) => ({ path, reviewed })),
          mode,
        });
        return {
          summary: response.summary,
          syncPaths: response.files.filter((f) => f.headChanged).map((f) => f.path),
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
        };
      });
    },

    "POST review/undo": async (entry, ref, url, body, scopes, op): Promise<UndoResult> => {
      return runWithOp(op, async () => {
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

    "GET sync-status": (entry, ref): SyncStatusPayload =>
      viewedSyncInstance.syncStatus(refKey(ref)),

    "GET review": async (entry, ref, url) => {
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
          pendingDiscards,
        );
        return {
          ...outbox.mergeOutbox(reconciled, outboxFor(entry.session)),
          ...(connectivity.isOnline() ? {} : { offline: true }),
        };
      }
      return updateReviewPayload(entry, ref, true);
    },

    "POST review/comments": async (entry, ref, url, body) => {
      const session = entry.session;
      const comment = asReviewCommentBody(body);
      const mode = comment.mode ?? "review";
      // Normalized once, shared verbatim by the online mutation and the
      // outbox entry — a replayed comment must be the same thread the online
      // path would have opened.
      // Content that no longer exists at head is anchored at the earlier
      // PR commit that has it (src/commitAnchor.ts); null means head.
      const anchorCommit =
        comment.subjectType === "LINE" && comment.commit !== undefined
          ? await resolveAnchorCommit(session, comment.commit)
          : null;
      // A single comment's REST replay needs a commit sha GraphQL's
      // line-anchored addReviewThread never did — captured now, at the
      // same head the diff was shown against when the comment was drafted
      // (or at the anchor commit).
      const commitId = mode === "single" ? { commitId: anchorCommit ?? session.pr.headRefOid } : {};
      const input: outbox.OutboxCommentInput =
        comment.subjectType === "FILE"
          ? { path: comment.path, subjectType: "FILE", body: comment.body, mode, ...commitId }
          : {
              path: comment.path,
              subjectType: "LINE",
              line: comment.line,
              side: comment.side ?? "RIGHT",
              // A multi-line thread defaults its start side to the end side.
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
      if (anchorCommit !== null && mode === "review" && input.subjectType === "LINE") {
        // No outbox for this one: joining a pending review at an earlier
        // commit depends on the viewer's pending review at post time.
        requireOnline();
        await addReviewCommentAtCommit(session, anchorCommit, input);
        return updateReviewPayload(entry, ref);
      }
      if (!connectivity.isOnline()) {
        return acceptIntoOutbox(session, { kind: "comment", comment: input });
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
            await github.createSingleComment(
              session.repo,
              session.pr.number,
              anchorCommit ?? session.pr.headRefOid,
              input,
            );
            await acknowledgeOwnUpdate(ref);
          });
          // GitHub records a single comment as a submitted review of its own,
          // so it may now be the viewer's last review.
          await reviewPublished(ref, session);
        } else {
          await addPendingReviewComment(session.repo, session.pr.number, session.pr.id, input);
        }
      } catch (error) {
        // We only just found out we're offline: keep the comment anyway.
        if (isNetworkError(error)) {
          return acceptIntoOutbox(session, { kind: "comment", comment: input });
        }
        // The shared rule, in GitHub's words: no single comment while the
        // viewer has a pending review (the client withholds the button first).
        if (mode === "single" && isOnePendingReviewError(error)) {
          throw new BadRequest(SINGLE_WHILE_PENDING_REFUSAL);
        }
        throw error;
      }
      return updateReviewPayload(entry, ref);
    },

    "PATCH review/comments": async (entry, ref, url, body) => {
      const session = entry.session;
      const { id, body: text } = asCommentEditBody(body);
      // A local (unsynced) comment's edit is an outbox write — no GitHub
      // round-trip, so it works offline AND online (a kept syncError entry).
      if (outbox.isLocalId(id)) {
        if (
          !outbox.updateEntryBody(session.repo, session.pr.number, outbox.fromLocalId(id), text)
        ) {
          throw new BadRequest(`no local comment with id ${id}`);
        }
        return getReviewPayload(session);
      }
      requireOnline();
      // Works on pending AND published comments (verified live) — GitHub
      // itself rejects edits the viewer isn't allowed, and that rejection is
      // surfaced as the error response; purr can't know the viewer better
      // than gh's own auth does. Editing a published comment bumps the PR's
      // `updatedAt` (a pending one doesn't), so acknowledge best-effort.
      await withOwnMutation(ref, async () => {
        await github.updateReviewComment(id, text);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "DELETE review/comments": async (entry, ref, url, body) => {
      const session = entry.session;
      const { id } = asCommentDeleteBody(body);
      // Deleting a local comment (a stuck syncError entry included) just
      // removes it from the outbox — it never existed on GitHub.
      if (outbox.isLocalId(id)) {
        if (!outbox.removeEntry(session.repo, session.pr.number, outbox.fromLocalId(id))) {
          throw new BadRequest(`no local comment with id ${id}`);
        }
        return getReviewPayload(session);
      }
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.deleteReviewComment(id);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "POST review/replies": async (entry, ref, url, body) => {
      const session = entry.session;
      const { threadId, body: text } = asThreadReplyBody(body);
      // A local thread has no GitHub node id to anchor a reply to until its
      // own replay lands — replaying a reply before/without its thread would
      // be undispatchable, so this is refused rather than queued.
      if (outbox.isLocalId(threadId)) {
        throw new BadRequest("this comment hasn't synced to GitHub yet — reply once it has");
      }
      if (!connectivity.isOnline()) {
        return acceptIntoOutbox(session, { kind: "reply", threadId, body: text });
      }
      return withOwnMutation(ref, async () => {
        try {
          // GitHub's semantics: joins the pending review when one exists,
          // posts immediately otherwise. Either way, acknowledging afterward
          // is safe — joining a pending review never bumps `updatedAt`, so
          // the refetch below just observes the same value it already
          // tracked.
          await github.replyToThread(threadId, text);
        } catch (error) {
          if (isNetworkError(error)) {
            return acceptIntoOutbox(session, { kind: "reply", threadId, body: text });
          }
          throw error;
        }
        await acknowledgeOwnUpdate(ref);
        const payload = await updateReviewPayload(entry, ref);
        // Posted immediately (no pending review to join), a reply is a
        // submitted review of its own on GitHub: it may now be the viewer's last.
        if (!payload.pending) await reviewPublished(ref, entry.session);
        return payload;
      });
    },

    "POST review/resolve": async (entry, ref, url, body) => {
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.resolveReviewThread(asThreadBody(body).threadId);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "POST review/unresolve": async (entry, ref, url, body) => {
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.unresolveReviewThread(asThreadBody(body).threadId);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "POST review/reactions": async (entry, ref, url, body) => {
      requireOnline();
      const { subjectId, content, remove } = asReactionBody(body);
      // The client updates its cache optimistically, so there is no payload to
      // refetch — but the OWN-MUTATION WINDOW is still needed. A reaction bumps the
      // PR's `updatedAt`, so a poll tick landing while this call is in flight diffs
      // it as upstream drift and logs an `activity` event: a tab dot, a feed line and
      // a TabCard row for the user's own thumbs-up.
      await withOwnMutation(ref, async () => {
        await (remove
          ? github.removeReaction(subjectId, content)
          : github.addReaction(subjectId, content));
        await acknowledgeOwnUpdate(ref);
      });
      return { ok: true };
    },

    "POST review/body": async (entry, ref, url, body) => {
      const session = entry.session;
      requireOnline();
      const text = asReviewBodyBody(body).body ?? "";
      const setBody = async (pending: { id: string; body: string }): Promise<void> => {
        if (pending.body === text) return;
        try {
          await github.updatePendingReviewBody(pending.id, text);
        } catch (error) {
          // A pending review created bodyless (e.g. on github.com, or by a
          // comment) can never take a body via the API. Persistence here is
          // best-effort — the submit route passes the body along anyway,
          // which GitHub accepts even on bodyless pending reviews.
          if (!isMissingBodyQuirk(error)) throw error;
        }
      };
      // Creating WITH the body is the only way it stays editable (GitHub
      // refuses body edits on reviews created without one); an empty body
      // creates nothing.
      const pending = await getOrCreatePendingReview(
        session.repo,
        session.pr.number,
        text ? async () => (await github.createPendingReview(session.pr.id, text)).id : null,
      );
      if (!pending.created && pending.id !== null) {
        await setBody({ id: pending.id, body: pending.body });
      }
      return updateReviewPayload(entry, ref);
    },

    "POST review/submit": async ({ session }, ref, url, body): Promise<SubmitResult> => {
      requireOnline();
      const { event, body: text } = asSubmitBody(body);
      let viewer = session.viewerLogin;
      let blocked = eventBlockedReason(
        viewer,
        session.pr.author?.login,
        event,
        session.pr.author?.is_bot,
      );
      if (blocked !== null) {
        // If session.viewerLogin was carried from an earlier lookup, re-check
        // live viewer login in case of `gh auth switch` before refusing with 400.
        try {
          const liveViewer = await viewerLogin();
          if (liveViewer !== null && liveViewer !== viewer) {
            await publishOn(session, () => {
              session.viewerLogin = liveViewer;
            });
            viewer = liveViewer;
            blocked = eventBlockedReason(
              viewer,
              session.pr.author?.login,
              event,
              session.pr.author?.is_bot,
            );
          }
        } catch {
          // ignore lookup error, stick with original blocked verdict
        }
      }
      if (blocked !== null) throw new BadRequest(blocked);
      // Submitting with no pending review (e.g. a plain Approve) still goes
      // through a pending review — created and submitted in one request.
      const reviewId = await ensurePendingReview(session);
      const result = await withOwnMutation(ref, async () => {
        const submitted = await github
          .submitPendingReview(reviewId, event, text)
          .catch((error: unknown) => {
            if (!isEmptyReviewError(error)) throw error;
            throw new BadRequest(
              "GitHub won't submit an empty review — write an overall comment or add an inline comment first.",
            );
          });
        await acknowledgeOwnUpdate(ref);
        return submitted;
      });
      // The review just submitted IS now the viewer's last one, so the
      // "since my review" anchor is stale the moment this returns. Re-resolve
      // it here (best-effort inside `attachLastReview`) rather than leaving
      // the rail entry pointing at the previous review until the next refresh.
      await reviewPublished(ref, session);
      return { state: result.state, url: result.url };
    },

    "DELETE review": async (entry, ref) => {
      const session = entry.session;
      requireOnline();
      const pending = await github.getPendingReview(session.repo, session.pr.number);
      if (pending) await github.deletePendingReview(pending.id);
      // Record OUR OWN discard so the immediate reconcile below (and only
      // it, within PENDING_DISCARD_WINDOW_MS) strips the discarded review's
      // comments if they linger in reviewThreads for a beat (read-after-
      // write lag, observed live) — without this evidence, a later plain GET
      // racing another client's pending review must not strip anything.
      recordPendingDiscard(prKey(session), undefined, pendingDiscards);
      return updateReviewPayload(entry, ref, true);
    },

    "POST review/conversation": async (entry, ref, url, body) => {
      const session = entry.session;
      const { body: text } = asConversationBody(body);
      if (!connectivity.isOnline()) {
        return acceptIntoOutbox(session, { kind: "conversation", body: text });
      }
      return withOwnMutation(ref, async () => {
        try {
          await github.addConversationComment(session.pr.id, text);
        } catch (error) {
          if (isNetworkError(error)) {
            return acceptIntoOutbox(session, { kind: "conversation", body: text });
          }
          throw error;
        }
        await acknowledgeOwnUpdate(ref);
        return updateReviewPayload(entry, ref);
      });
    },

    "PATCH review/conversation": async (entry, ref, url, body) => {
      const session = entry.session;
      const { id, body: text } = asCommentEditBody(body);
      // Local (unsynced) conversation comments edit in the outbox, same as
      // local review comments do in PATCH review/comments above.
      if (outbox.isLocalId(id)) {
        if (
          !outbox.updateEntryBody(session.repo, session.pr.number, outbox.fromLocalId(id), text)
        ) {
          throw new BadRequest(`no local comment with id ${id}`);
        }
        return getReviewPayload(session);
      }
      requireOnline();
      // Same trust model as PATCH review/comments: GitHub enforces who may
      // edit (mirrored client-side by `viewerCanUpdate`); its rejection is
      // the error surface.
      await withOwnMutation(ref, async () => {
        await github.updateIssueComment(id, text);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "DELETE review/conversation": async (entry, ref, url, body) => {
      const session = entry.session;
      const { id } = asCommentDeleteBody(body);
      if (outbox.isLocalId(id)) {
        if (!outbox.removeEntry(session.repo, session.pr.number, outbox.fromLocalId(id))) {
          throw new BadRequest(`no local comment with id ${id}`);
        }
        return getReviewPayload(session);
      }
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.deleteIssueComment(id);
        await acknowledgeOwnUpdate(ref);
      });
      return updateReviewPayload(entry, ref);
    },

    "PATCH review/description": async ({ session }, ref, url, body) => {
      const { body: text } = asDescriptionBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.updatePullRequestBody(session.pr.id, text);
        session.pr.body = text;
        if (useSessionCache) {
          sessionCache.saveSession(ref, session);
        }
        await acknowledgeOwnUpdate(ref);
      });
      return { ok: true, body: text };
    },

    "POST refresh": async (entry, ref) => {
      const mode = currentWhitespaceMode();
      // A refresh rebuilds the session from `gh pr view` + git fetch — pure
      // GitHub round-trips; failing fast beats a rebuild that can't succeed.
      requireOnline();
      // Rebuild-then-swap, never invalidate-then-open: `requireOnline` can
      // pass on a STALE-online tracker (the poller probes at most every 60s),
      // and an invalidated session whose rebuild then fails on the network
      // would strand the PR — every later route (outboxed comments included)
      // dead-ends in sessions.open. `rebuild` builds off to the side and only
      // swaps in on success; a failure keeps the old session serving.
      let refreshed: SessionEntry;
      try {
        refreshed = await sessions.rebuild(ref);
        seedFingerprints(ref, refreshed.session);
        startCarryOver(ref, refreshed.session);
      } catch (error) {
        // A rebuild can also fail on the GIT half (fetch of the PR head),
        // which doesn't ride gh's connectivity-reporting seam — classify and
        // report here so a network failure flips the tracker (and the UI's
        // indicator) immediately instead of a poll interval later. API-
        // classified errors pass through unflipped, exactly like the seam.
        connectivity.reportGhFailure(error);
        // The catch-all maps network-shaped failures to the offline 503 —
        // the client keeps the old session and toasts "You're offline".
        throw error;
      }
      if (useSessionCache) {
        sessionCache.invalidateReviewPayload(ref);
      }
      moveService.clearCache(refreshed.session.dir);
      // Rebuilding the session is the explicit "I've seen the changes" signal
      // — reset the poller's baseline to it so the badge clears immediately,
      // not on whatever the next 30s status poll happens to see.
      poller.track(ref, statusBaseline(refreshed.session));
      // If a Viewed batch was stale-dropped (the PR moved past the old
      // session's head before its verdicts could be pushed), the rebuild is
      // the moment GitHub can converge: one full reconciliation against the
      // NEW head, fired off unawaited and failure-tolerant (a failure keeps
      // the flag, so the next refresh owes it again). Refreshes with no
      // stale-skip owed skip this entirely — it is not a per-refresh sync.
      void viewedSyncInstance.reconcileAfterRefresh(refKey(ref), async () => {
        await review.syncViewed(refreshed.session, {
          github,
          connectivity,
          viewedSync: viewedSyncInstance,
          baseChangeDeps,
        });
      });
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
      return { ...value, stamp };
    },

    "GET status": async (entry, ref): Promise<PrStatusPayload> => {
      // The first answer after an open waits on the poller's first check: the
      // session (and so the baseline) may be a snapshot restored from disk.
      await poller.settled(ref);
      return poller.status(ref);
    },

    /**
     * The header's CI-checks chip and reviewer strip, refreshed by the SAME
     * poll loop `GET status` reads from — never a second poller. Served
     * from the poller's last observation (empty rollup/no reviewers for an
     * untracked ref), so this never itself makes a `gh` call.
     */
    "GET checks": (entry, ref): PrChecksPayload => poller.checks(ref),

    /**
     * CI check annotations as evidence for a view (scope).
     * Served from memory while the completed-checks fingerprint is unchanged;
     * fetches from GitHub via GraphQL when completed runs change.
     */
    "GET annotations": async (
      { session },
      ref,
      url,
      body,
      scopes,
    ): Promise<CheckAnnotationsPayload> => {
      const scope = scopes.raw["query.scope"] ?? "head";
      const R = scopeFor(session, scopes, "query.scope").right;

      // One commit's own check runs and annotations, cached against the rollup
      // that describes that very commit (see `annotationRollupFor`).
      const commitAnnotations = (commit: string) =>
        annotationsCache.getAnnotations({
          sessionKey: refKey(ref),
          commit,
          checks: annotationRollupFor(commit, {
            polled: poller.checks(ref),
            isHead: commit === session.head,
            ownRollup: session.commitChecks?.get(commit),
            sessionHeadRollup: session.pr.statusCheckRollup,
          }),
          fetcher: async () => {
            requireOnline();
            return mapCheckSuites(commit, await github.checkAnnotationsFor(session.repo, commit));
          },
        });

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
      };
    },

    /**
     * Package manifest and lockfile changes for a scope.
     */
    "GET dependencies": async (
      { session },
      _ref,
      _url,
      _body,
      scopes,
    ): Promise<DependencyChangesPayload> => {
      const scope = scopes.raw["query.scope"] ?? "head";
      const r = scopeFor(session, scopes, "query.scope");
      const pairKey = `${r.left}..${r.right}`;

      let sessionMap = dependenciesCache.get(session);
      if (!sessionMap) {
        sessionMap = new Map();
        dependenciesCache.set(session, sessionMap);
      }

      const { items, notes } = await cachedDependencyChanges(sessionMap, pairKey, () =>
        dependencyChanges({
          dir: session.dir,
          left: r.left,
          right: r.right,
          conflicted: r.conflicted,
          scope,
          view: resolutionOf(r),
          owner: splitOwnerRepo(session.repo).owner,
        }).then((payload) => ({ items: payload.items, notes: payload.notes })),
      );
      return {
        scope,
        view: resolutionOf(r),
        items,
        notes,
      };
    },

    /**
     * Package insight data for an added or changed dependency.
     */
    "GET dependency-insight": async (_entry, _ref, url): Promise<DependencyInsightPayload> => {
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
      return await dependencyInsight.insight(query);
    },

    /**
     * Batch screen lockfile findings.
     */
    "POST dependency-screen": async (
      _entry,
      _ref,
      _url,
      body,
    ): Promise<DependencyScreenPayload> => {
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
              ecosystem: typeof prevLookupObj.ecosystem === "string" ? prevLookupObj.ecosystem : "",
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
        const validScreens = await dependencyInsight.screen(validItems);
        for (let j = 0; j < validIndices.length; j++) {
          screens[validIndices[j]!] = validScreens[j] ?? { signals: [], unavailable: [] };
        }
      }

      return { screens };
    },

    /**
     * The merge box (§4.1): ONE GraphQL read, mapped by the pure
     * `deriveMergeBox`. On demand only — the box mounts, `status.updatedAt`
     * moves, or the `UNKNOWN` backoff fires — never on the 60s poll loop, which
     * carries only `mergeStateStatus`/`mergeable` for the button's live state.
     *
     * `requireOnline` first: the box's whole point is a decision about GitHub's
     * CURRENT state, and a stale box is exactly what §3.3's head pin exists to
     * prevent. The client's `useMergeBox` is disabled offline anyway; this is
     * the check of record.
     */
    "GET merge": async ({ session }, ref): Promise<MergeBoxPayload> => {
      requireOnline();
      const wire = await github.mergeBoxFor(
        session.repo,
        session.pr.number,
        session.pr.baseRefName,
      );
      return deriveMergeBox(wire, poller.checks(ref), { mergeDisabled: mergeDisabled() });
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
     *   6. the mutation, inside `withOwnMutation`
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
    "POST merge": async ({ session }, ref, url, body): Promise<MergeResultPayload> => {
      const input = asMergeBody(body);
      if (mergeDisabled()) throw new MergeDisabledError();
      requireOnline();
      // Claimed BEFORE the gate read and released in `finally`, so the window it
      // closes is exactly the one two concurrent callers would otherwise both pass
      // through — see `mergesInFlight` for why the client's own single-flight is not
      // enough by itself.
      const inFlightKey = refKey(ref);
      if (mergesInFlight.has(inFlightKey)) {
        throw new MergeRefused("in_flight", "a merge of this pull request is already running");
      }
      mergesInFlight.add(inFlightKey);
      try {
        const gate = await readMergeGate(session, ref, input);
        // A stacked PR (§5.4) never goes through the legacy mutation below —
        // GitHub refuses it there and requires the async endpoint instead.
        if (gate.box.stack !== null) {
          return await mergeStackedAsync(session, ref, gate, input);
        }
        // `session.pr.id` and the box's own `headRef.id` — the client sends
        // neither, so a stale component cannot name a different PR or ref (§3.6).
        const pullRequestId = pullRequestIdOf(gate.wire) ?? session.pr.id;
        const result = await withOwnMutation(ref, async () => {
          const merged = await github
            .mergePullRequest({
              pullRequestId,
              mergeMethod: input.method,
              expectedHeadOid: input.expectedHeadOid,
              ...(input.commitHeadline !== undefined && { commitHeadline: input.commitHeadline }),
              ...(input.commitBody !== undefined && { commitBody: input.commitBody }),
            })
            .catch(rethrowAsMergeRefusal);
          // Branch deletion is a SECOND mutation, only after the merge landed, and
          // its failure is reported rather than thrown: the merge already happened,
          // so failing the response here would tell the user their merge failed
          // when it did not (§1.7). The post-merge box offers a retry button.
          const deletion = await deleteHeadRefAfterMerge(gate, input.deleteBranch, github);
          await acknowledgeOwnUpdate(ref);
          return { merged, deletion };
        });
        return {
          checks: poller.checks(ref),
          mergeCommitOid: result.merged.mergeCommitOid,
          branchDeleted: result.deletion.deleted,
          ...(result.deletion.error !== undefined && { branchDeleteError: result.deletion.error }),
        };
      } finally {
        mergesInFlight.delete(inFlightKey);
      }
    },

    /**
     * The post-merge **Delete branch** button (and the retry for a merge whose
     * own deletion failed, or that left the checkbox unchecked). Its own fresh
     * read: the branch may already be gone — deleted by the repo setting, by
     * GitHub's own button, or by a colleague — and re-issuing `deleteRef` for a
     * ref that no longer exists is an error the user would read as a purr bug.
     */
    "POST merge/delete-branch": async ({ session }, ref): Promise<DeleteBranchResultPayload> => {
      if (mergeDisabled()) throw new MergeDisabledError();
      requireOnline();
      const wire = await github.mergeBoxFor(
        session.repo,
        session.pr.number,
        session.pr.baseRefName,
      );
      const box = deriveMergeBox(wire, poller.checks(ref), { mergeDisabled: false });
      if (box.prState !== "MERGED") {
        throw new MergeRefused("not_mergeable", "this pull request has not been merged", {
          status: box.mergeStateStatus,
          isDraft: box.isDraft,
          state: box.prState,
        });
      }
      const refId = headRefIdOf(wire);
      if (refId === null) {
        // Already gone — the caller's goal is satisfied, so this is a 200 with
        // `branchDeleted: true`, not an error to make the user act on. Checked
        // BEFORE `offered` below, which is false for an already-deleted head: a
        // satisfied request must not read as a refusal.
        return { checks: poller.checks(ref), branchDeleted: true };
      }
      // The SAME predicate the merge path's own deletion checks
      // (`deleteHeadRefAfterMerge`). This route used to check only "merged, and a
      // head ref exists", which let it delete a FORK's head — or the repository's
      // DEFAULT branch — neither of which the box ever offered. A retry button must
      // not be able to do something the thing it is retrying could not.
      if (!box.branchDeletion.offered) {
        throw new MergeRefused(
          "forbidden",
          box.branchDeletion.fork
            ? "the head branch lives in a fork — delete it from there"
            : box.branchDeletion.defaultBranch
              ? "the head branch is this repository's default branch"
              : box.branchDeletion.reason === "stack"
                ? "branch deletion is not offered for a stack merge; GitHub rebases the layer above onto trunk first"
                : "this repository deletes the head branch itself",
          { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState },
        );
      }
      const deletion = await withOwnMutation(ref, async () => {
        const outcome = await deleteHeadRef(refId, github);
        await acknowledgeOwnUpdate(ref);
        return outcome;
      });
      return {
        checks: poller.checks(ref),
        branchDeleted: deletion.deleted,
        ...(deletion.error !== undefined && { branchDeleteError: deletion.error }),
      };
    },

    /**
     * Enables auto-merge for the PR — merges automatically once all requirements
     * (status checks, reviews) pass.
     */
    "POST merge/enable-auto": async (
      { session },
      ref,
      _url,
      body,
    ): Promise<EnableAutoMergeResultPayload> => {
      const input = asEnableAutoMergeBody(body);
      if (mergeDisabled()) throw new MergeDisabledError();
      requireOnline();
      const inFlightKey = refKey(ref);
      if (mergesInFlight.has(inFlightKey)) {
        throw new MergeRefused("in_flight", "a merge of this pull request is already running");
      }
      mergesInFlight.add(inFlightKey);
      try {
        const gate = await readAutoMergeGate(session, ref, input);
        const pullRequestId = pullRequestIdOf(gate.wire) ?? session.pr.id;
        const autoMerge = await withOwnMutation(ref, async () => {
          const result = await github
            .enablePullRequestAutoMerge({
              pullRequestId,
              mergeMethod: input.method,
              expectedHeadOid: input.expectedHeadOid,
              ...(input.commitHeadline !== undefined && { commitHeadline: input.commitHeadline }),
              ...(input.commitBody !== undefined && { commitBody: input.commitBody }),
            })
            .catch(rethrowAsMergeRefusal);
          await acknowledgeOwnUpdate(ref);
          return result;
        });
        return { autoMerge };
      } finally {
        mergesInFlight.delete(inFlightKey);
      }
    },

    /**
     * Disables auto-merge for the PR.
     */
    "POST merge/disable-auto": async ({ session }, ref): Promise<DisableAutoMergeResultPayload> => {
      if (mergeDisabled()) throw new MergeDisabledError();
      requireOnline();
      const inFlightKey = refKey(ref);
      if (mergesInFlight.has(inFlightKey)) {
        throw new MergeRefused("in_flight", "a merge of this pull request is already running");
      }
      mergesInFlight.add(inFlightKey);
      try {
        const wire = await github.mergeBoxFor(
          session.repo,
          session.pr.number,
          session.pr.baseRefName,
        );
        const box = deriveMergeBox(wire, poller.checks(ref), { mergeDisabled: false });
        const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };
        if (box.prState !== "OPEN") {
          throw new MergeRefused(
            "not_mergeable",
            `this pull request is not open (${box.prState.toLowerCase()})`,
            gate,
          );
        }
        if (box.autoMerge === null) {
          return { disabled: true };
        }
        if (!box.viewerCanDisableAutoMerge) {
          throw new MergeRefused(
            "forbidden",
            "you do not have permission to disable auto-merge",
            gate,
          );
        }
        const pullRequestId = pullRequestIdOf(wire) ?? session.pr.id;
        await withOwnMutation(ref, async () => {
          await github.disablePullRequestAutoMerge({ pullRequestId }).catch(rethrowAsMergeRefusal);
          await acknowledgeOwnUpdate(ref);
        });
        return { disabled: true };
      } finally {
        mergesInFlight.delete(inFlightKey);
      }
    },

    /**
     * Re-requests a review from one login — the one mutation this layer
     * adds; purr otherwise stays review-only (see `github.requestReview`'s
     * doc). Refetches afterward via `acknowledgeOwnUpdate` (which also
     * refreshes checks/reviewers — see its doc) and returns the poller's
     * now-current view, so the strip updates immediately rather than
     * waiting on the next tick.
     */
    "POST review/reviewers/request": async (
      { session },
      ref,
      url,
      body,
    ): Promise<PrChecksPayload> => {
      const { login } = asReviewerRequestBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.requestReview(session.pr.id, login);
        await acknowledgeOwnUpdate(ref);
      });
      return poller.checks(ref);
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
    "POST review/reviewers": async ({ session }, ref, url, body): Promise<PrChecksPayload> => {
      const { login } = asLoginBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.requestReview(session.pr.id, login);
        await acknowledgeOwnUpdate(ref);
      });
      return poller.checks(ref);
    },

    /**
     * Removes a PENDING review request — never a submitted review, which
     * GitHub has no "un-submit" API for (see `github.removeReviewRequest`'s
     * doc for the REST-vs-GraphQL choice, and `ReviewStatusPill.tsx` for why the
     * UI only ever offers this on a still-pending row).
     */
    "DELETE review/reviewers": async ({ session }, ref, url, body): Promise<PrChecksPayload> => {
      const { login } = asLoginBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.removeReviewRequest(session.repo, session.pr.number, login);
        await acknowledgeOwnUpdate(ref);
      });
      return poller.checks(ref);
    },

    /** Assigns `login` to the PR — independent of reviewers (see `github.addAssignee`). */
    "POST review/assignees": async ({ session }, ref, url, body): Promise<PrChecksPayload> => {
      const { login } = asLoginBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.addAssignee(session.pr.id, login);
        await acknowledgeOwnUpdate(ref);
      });
      return poller.checks(ref);
    },

    /** Unassigns `login` from the PR. */
    "DELETE review/assignees": async ({ session }, ref, url, body): Promise<PrChecksPayload> => {
      const { login } = asLoginBody(body);
      requireOnline();
      await withOwnMutation(ref, async () => {
        await github.removeAssignee(session.pr.id, login);
        await acknowledgeOwnUpdate(ref);
      });
      return poller.checks(ref);
    },

    "GET mentionable": ({ session }, ref, url): Promise<MentionablePayload> =>
      mentionable(session, url.searchParams.get("q") ?? ""),

    "GET notes": async (entry): Promise<NotesPayload> => ({
      // Pure path lookup reads no coverage
      notes: await review.resolveNotes(entry.session, await entry.commitViews("shown")),
    }),

    "POST notes": async (entry, ref, url, body): Promise<NotesPayload> => {
      store.addNote(entry.session.state, asNoteCreateBody(body));
      review.persist(entry.session);
      // Pure path lookup reads no coverage
      return { notes: await review.resolveNotes(entry.session, await entry.commitViews("shown")) };
    },

    "GET marks": async (entry, ref, url, body, scopes): Promise<MarksPayload> => {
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
            currentScopes = await prepareScopes(ref, preparedSession, url, body, "GET marks");
            continue;
          }
          throw error;
        }
      }
      throw new Error("retry limit reached");
    },

    "POST marks/batch": async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
      return runWithOp(op, async () => {
        const batch = asMarkBatchBody(body);
        return await handleMarksBatch(entry, ref, batch);
      });
    },

    "POST marks": async (entry, ref, url, body, scopes, op): Promise<MarkBatchResponse> => {
      return runWithOp(op, async () => {
        const single = asMarkBody(body);
        return await handleMarksBatch(entry, ref, {
          expectedBase: single.expectedBase,
          expectedHead: single.expectedHead,
          scope: single.scope,
          changes: [
            {
              path: single.path,
              side: single.side,
              start: single.start,
              end: single.end,
              on: single.on,
            },
          ],
          mode: single.mode,
        });
      });
    },
  };

  /**
   * `PATCH`/`DELETE .../notes/:id` — the one route shape needing a path
   * param, so it is matched separately from the static `prRoutes` table
   * rather than growing that table a param syntax for one endpoint.
   */
  const NOTE_ID_TAIL = /^notes\/([^/]+)$/;
  const OP_ID_TAIL = /^review\/ops\/([^/]+)$/;
  const WRITE_TAILS = new Set(["reviewed", "reviewed/bulk", "marks", "marks/batch", "review/undo"]);

  const noteIdRoute = async (
    method: string,
    entry: SessionEntry,
    id: string,
    body: unknown,
  ): Promise<NotesPayload> => {
    const found =
      method === "PATCH"
        ? store.updateNote(entry.session.state, id, asNotePatchBody(body)) !== null
        : store.removeNote(entry.session.state, id);
    if (!found) throw new BadRequest(`no note with id ${id}`);
    review.persist(entry.session);
    // Pure path lookup reads no coverage
    return { notes: await review.resolveNotes(entry.session, await entry.commitViews("shown")) };
  };

  const routes: Record<string, RouteHandler> = {
    "GET /api/boot": async (): Promise<BootPayload> => ({
      initialPr: initial,
      currentRepo: await github.currentRepoOrNull(),
      viewer: await viewerLogin(),
      // No background downloads wired in ⇒ every clone really is eager, which
      // is what the opening view's copy should say.
      historyPolicy: deepen ? effectiveHistoryPolicy() : "eager",
      ghVersion: await github.ghVersionAsync(),
      bootId: BOOT_ID,
    }),

    "GET /api/connectivity": (): ConnectivityPayload => ({
      ...connectivity.snapshot(),
      outboxCount: outbox.outboxCount(store.stateDir()),
      lastSync: dispatch.getLastSync(),
    }),

    /**
     * Server-Sent Events stream for push notifications (e.g. progressive move detection).
     * Spec: docs/superpowers/specs/2026-09-18-progressive-move-detection-design.md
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
    "PUT /api/presence": (_url, body): { ok: true } => {
      const { window, seq, prs } = asPresenceBody(body);
      owners.lease(window, seq, prs);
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
      prs: await cachedRecents(),
    }),

    // `scope=` is the chip: `repo:owner/name`, `user:owner`, or `all`. An
    // unrecognized value degrades to a global search rather than 400ing. The
    // signal lets a keystroke the user has already typed past release its
    // parked slot instead of being searched for nobody.
    "GET /api/prs/search": (url, _body, signal) =>
      searchPrs({
        query: url.searchParams.get("q") ?? "",
        scope: parseScopeParam(url.searchParams.get("scope")),
        signal,
      }),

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
     * This handler ignores the dispatcher's `signal` (the shared
     * `RouteHandler` type carries one for every route, but a handler
     * declaring fewer parameters is still a valid implementation of it):
     * unlike the finder's per-keystroke coalescing, `browsePrs`'s
     * single-flight cache is harmless to let finish even if THIS caller
     * navigated away — the next caller for the same key gets an
     * already-warm answer instead of the request being wasted.
     */
    "GET /api/prs/browse": async (url): Promise<BrowsePayload> => {
      const filter = parseFilterParam(url.searchParams.get("filter"));
      const { rows, total, cursor, remote } = await browsePrs({
        scope: parseScopeParam(url.searchParams.get("scope")),
        filter,
        state: parseStateParam(url.searchParams.get("state")),
        sort: parseSortParam(url.searchParams.get("sort")),
        after: url.searchParams.get("after") ?? undefined,
        recentlyClosed: url.searchParams.get("recentlyClosed") === "1",
        unresolvedThreads: filter === "author" && url.searchParams.get("unresolved") === "1",
      });
      return { rows, total, cursor, viewer: await viewerLogin(), remote };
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
    "GET /api/activity": (url): Record<string, PrActivityPayload> => {
      const result: Record<string, PrActivityPayload> = {};
      for (const { key, ref } of parsePrKeys(url.searchParams.get("prs"))) {
        result[key] = poller.activity(ref);
      }
      return result;
    },

    /**
     * Every named tab's at-a-glance identity — title, author, state,
     * branches — in ONE budget-gated GraphQL call (design
     * `2026-09-03-tab-identity-design.md` §3). The tab strip's boot batch:
     * without it, a restored tab that was never activated this launch has no
     * way to learn its own title short of building its session, which is
     * three `gh` subprocesses and (cold) a bare clone.
     *
     * Deliberately NOT a PR-scoped route (`PR_PATH`), so it never reaches
     * `openTracked`: no session, no clone, no `poller.touch`. Same `?prs=`
     * parser, dedupe and cap as `GET /api/activity` above. Never throws for a
     * remote failure — the strip must paint whatever purr already has, so an
     * offline/rate-limited/refused call answers 200 with saved titles and a
     * `remote.status` that says why (`src/prIdentity.ts`).
     */
    "GET /api/prs/identity": async (url): Promise<PrIdentitiesPayload> =>
      prIdentities(parsePrKeys(url.searchParams.get("prs")).map(({ ref }) => ref)),

    /**
     * Uploads one pasted/dropped attachment and returns its hosted URL for
     * the composer to link. Not outboxable while offline (see
     * src/attachments.ts) — `requireOnline` fails it fast with the standard
     * 503 instead of pretending to queue a blob.
     */
    "POST /api/attachments": async (_url, body): Promise<AttachmentPayload> => {
      const request = asAttachmentBody(body);
      // ALL validation before the offline guard: a 10MB-over-cap or wrong-type
      // file is a 400 whether or not the network is up, and reporting "you're
      // offline" for it sends the user chasing the wrong problem. Same
      // 400-before-503 ordering the error mapping below establishes.
      if (!isKnownAttachmentRepo(request.repo, sessions.openRefs(), store.listSessions())) {
        throw new BadRequest(`repo is not one of the reviewed pull requests: ${request.repo}`);
      }
      const validated = attachments.validateAttachment(request);
      requireOnline();
      const url = await github.uploadUserAttachmentAsync({ repo: request.repo, ...validated });
      return { url };
    },

    /**
     * Resolves free text to a canonical PR ref — parse only, NO session
     * build. The session builds when the client's own `GET …/session`
     * arrives (`openTracked`), off this response's critical path: a cold
     * auto-clone takes tens of seconds and used to hold the selector (and
     * its response) hostage for all of it. A build failure surfaces on that
     * GET, which is exactly what the client's session-error escape watches.
     */
    "POST /api/pr/open": async (url, body): Promise<OpenPrResult> => {
      const { ref: text } = asOpenBody(body);
      // Bare numbers scope to gh's resolved base repo (upstream in a fork).
      const ref = parsePrRef(text, await github.currentRepoOrNull());
      if (!ref) {
        // A bare number parses fine — it just has nothing to scope to here.
        // "cannot parse: 42" sent users chasing the wrong problem.
        throw new BadRequest(
          /^#?\d+$/.test(text.trim())
            ? `a bare number needs a repo — run purr inside a clone of it, or paste owner/repo#${text.replace(/\D/g, "")} or the PR URL`
            : `cannot parse PR reference: ${text}`,
        );
      }
      return { ref };
    },

    /** Settings → Storage's data source (design §5), and `purr list`'s cache line. */
    "GET /api/storage": async (): Promise<StoragePayload> => {
      if (!storage) throw new StorageDisabledError();
      return storage.payload();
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
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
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
      return sendJson(res, 403, { error: "cross-origin request rejected" });
    }
    // `close` fires on every request, successful or not; only a close with
    // no response written is an abandoned request.
    const abandoned = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) abandoned.abort();
    });
    const scoped = parsePrPath(url.pathname);
    const invalidateRepoSessions = (owner: string, repo: string): void => {
      for (const openRef of sessions.openRefs()) {
        if (openRef.owner === owner && openRef.repo === repo) {
          sessions.invalidate(openRef);
          lastReviewPayloads.delete(refKey(openRef));
          if (useSessionCache) {
            sessionCache.deleteSession(openRef);
          }
        }
      }
    };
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
        sessions.invalidate(ref);
        lastReviewPayloads.delete(refKey(ref));
        if (useSessionCache) {
          sessionCache.deleteSession(ref);
        }
      } else if (ownerRepo) {
        invalidateRepoSessions(ownerRepo.owner, ownerRepo.repo);
      }
      moveService.clearCache();
      sendJson(res, 503, {
        error: REPO_MISSING_MESSAGE,
        code: "repo_missing",
      });
    };

    const opIdMatch = scoped && req.method === "GET" ? OP_ID_TAIL.exec(scoped.tail) : null;
    if (scoped && opIdMatch?.[1]) {
      const id = decodeURIComponent(opIdMatch[1]);
      const epochParam = url.searchParams.get("epoch");
      const epoch = epochParam !== null ? Number(epochParam) : null;
      const ledger = owners.get(`${scoped.ref.owner}/${scoped.ref.repo}`, scoped.ref.number);
      if (!ledger || epoch === null || Number.isNaN(epoch) || ledger.epoch !== epoch) {
        return sendJson(res, 200, { status: "unknown-owner" });
      }
      return sendJson(res, 200, ledger.ops.lookup(id));
    }

    const op = url.searchParams.get("op");
    const epochParam = url.searchParams.get("epoch");
    let writeOpContext: { ledger: Ledger; ops: OperationRegistry; id: string } | null = null;
    if (
      scoped &&
      req.method === "POST" &&
      WRITE_TAILS.has(scoped.tail) &&
      op !== null &&
      epochParam !== null
    ) {
      const ledger = owners.get(`${scoped.ref.owner}/${scoped.ref.repo}`, scoped.ref.number);
      const epoch = Number(epochParam);
      if (!ledger || Number.isNaN(epoch) || ledger.epoch !== epoch) {
        return sendJson(res, 409, {
          error: responseError("this PR has another owner now; read it again").message,
          code: "stale_epoch",
          epoch: ledger?.epoch ?? null,
        });
      }
      const end = ledger.admit();
      if (res.closed || res.destroyed) end();
      else res.on("close", end);

      const prior = ledger.ops.register(op);
      if (prior) {
        if (prior.status === "pending") {
          return sendJson(res, 409, {
            code: "pending",
            error: responseError("this change is still being saved").message,
          });
        }
        if (prior.status === "refused") {
          return sendJson(res, 409, {
            code: "refused",
            error: responseError("this change was not saved").message,
          });
        }
        return sendJson(res, 200, {
          duplicate: true,
          status: "committed",
          committed: prior.committed,
        });
      }
      writeOpContext = { ledger, ops: ledger.ops, id: op };
    }
    try {
      const hasBody = ["POST", "PATCH", "PUT", "DELETE"].includes(req.method ?? "");
      let body: unknown = null;
      if (hasBody) {
        try {
          body = await readBody(req);
        } catch (error) {
          if (writeOpContext) {
            writeOpContext.ops.refuse(writeOpContext.id);
          }
          throw error;
        }
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) {
        const result = await route(url, body, abandoned.signal, req, res);
        if (res.headersSent || res.writableEnded) return;
        return sendJson(res, 200, result ?? { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/asset-proxy") {
        const targetUrl = url.searchParams.get("url");
        if (!targetUrl) throw new BadRequest("missing url parameter");
        let current: URL;
        try {
          current = new URL(targetUrl);
        } catch {
          throw new BadRequest("invalid url");
        }
        const entry = assetProxyEntry(current);
        if (!entry) throw new BadRequest("disallowed asset url");
        const token = entry.sendToken ? await github.ghTokenAsync() : null;

        const signal = AbortSignal.any([
          abandoned.signal,
          AbortSignal.timeout(assetProxyTimeoutMs),
        ]);

        let result: AssetResult;
        try {
          result = await fetchAsset(current, token, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
          if (abandoned.signal.aborted) return; // the client hung up: nobody to answer
          return sendJson(res, 504, { error: "upstream asset timed out" });
        }
        if (!result.ok) return sendJson(res, result.status, { error: result.error });
        return sendUntrustedBytes(
          res,
          result.bytes,
          result.contentType,
          "private, max-age=86400",
          result.filename,
        );
      }
      const userMatch = req.method === "GET" ? USER_PATH.exec(url.pathname) : null;
      if (userMatch?.[1]) {
        let login: string;
        try {
          // Malformed percent-encoding (e.g. `%zz`) throws a URIError, not a
          // validation failure purr defines — mapped to the same 400 an
          // invalid-charset login gets, rather than an uncaught 500.
          login = decodeURIComponent(userMatch[1]);
        } catch {
          throw new BadRequest("login must be a valid GitHub username");
        }
        if (!isValidLogin(login)) throw new BadRequest("login must be a valid GitHub username");
        const profile: UserProfilePayload | { error: string } = (await userProfile(login)) ?? {
          error: `no such user: ${login}`,
        };
        return sendJson(res, "error" in profile ? 404 : 200, profile);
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
          return await serveStatic(res, url.pathname, shell);
        }
        if (!deepen) throw new DeepenDisabledError();
        const ref = { owner: owner.toLowerCase(), repo: name.toLowerCase(), number: 0 };
        const dir = cloneCachePath(ref);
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
            ? await deepen.ensure(dir, repo, { consented: true })
            : await deepen.state(dir, repo),
        );
      }
      const uiStatePrMatch = req.method === "PUT" ? UI_STATE_PR_PATH.exec(url.pathname) : null;
      if (uiStatePrMatch?.[1] && uiStatePrMatch[2] && uiStatePrMatch[3]) {
        const [, owner, repo, number] = uiStatePrMatch;
        // `..` and leading-`-` segments must never become a bucket key (they
        // never touch a path join here, but the key is user-visible in the
        // state file and must stay a canonical PR ref).
        if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
          throw new BadRequest(`invalid repo: ${owner}/${repo}`);
        }
        const state = uiStateStore.load(uiStateStore.instanceKey(shell));
        const key = uiStateStore.prKey(owner, repo, Number(number));
        const checked = asUiStatePatch(body);
        const result = uiStateStore.patchPr(state, key, checked.patch);
        uiStateStore.save(state);
        const payload: UiStatePrResult = {
          pr: result.bucket,
          ...rejectedKeys(checked.rejected, result.rejected),
        };
        return sendJson(res, 200, payload);
      }
      const reposMatch = req.method === "GET" ? REPOS_PATH.exec(url.pathname) : null;
      if (reposMatch?.[1] && reposMatch[2] && reposMatch[3]) {
        const [, ownerRaw, repoRaw, tail] = reposMatch;
        if (!isValidRepoSegment(ownerRaw) || !isValidRepoSegment(repoRaw)) {
          throw new BadRequest(`invalid repo: ${ownerRaw}/${repoRaw}`);
        }
        const owner = ownerRaw.toLowerCase();
        const repo = repoRaw.toLowerCase();
        const ref = { owner, repo, number: 0 };
        let dir: string | null = null;
        const openRef = sessions.openRefs().find((r) => r.owner === owner && r.repo === repo);
        if (openRef) {
          const entry = await sessions.open(openRef);
          dir = entry.session.dir;
        } else {
          const cacheDir = cloneCachePath(ref);
          if (existsSync(cacheDir)) {
            dir = cacheDir;
          } else {
            const cwd = process.cwd();
            if (
              (await git.insideRepo()) &&
              (await git.remoteRepoOf(cwd))?.toLowerCase() === `${owner}/${repo}`
            ) {
              dir = cwd;
            } else {
              for (const saved of store.listSessions()) {
                if (
                  saved.repo.toLowerCase() === `${owner}/${repo}` &&
                  saved.repoPath &&
                  existsSync(saved.repoPath)
                ) {
                  dir = saved.repoPath;
                  break;
                }
              }
            }
          }
        }
        if (!dir) {
          return sendJson(res, 404, { error: `no clone found for ${owner}/${repo}` });
        }

        if (tail === "blob") {
          const path = requireRepoPath(url.searchParams.get("path"));
          const rev = requireString(url.searchParams.get("rev"), "rev");
          const resolved = await resolveRev(dir, rev);
          if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
          const blob = await git.fileBlobAt(resolved, path, dir);
          if (!blob) throw new NotFound(`file not found: ${path} at ${rev}`);
          return sendJson(res, 200, {
            owner,
            repo,
            rev,
            oid: resolved,
            path,
            content: blob.content,
            lines: blob.lines,
            totalLines: blob.totalLines,
            binary: blob.binary,
            size: blob.size,
          });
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
            const fileLines = git.blobLineArray(await git.fileContentAt(resolved, path, dir));
            to = Math.max(1, fileLines.length);
          } else {
            const range = requireLineRange(
              url.searchParams.get("from"),
              url.searchParams.get("to"),
            );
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
          return sendJson(
            res,
            200,
            await review.commitDiffFor(dir, resolved, {
              path,
              context,
              ignoreWhitespace,
              parent: url.searchParams.get("parent"),
            }),
          );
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
          return sendJson(
            res,
            200,
            await review.commitDetailFor(
              dir,
              resolved,
              owner,
              repo,
              url.searchParams.get("parent"),
            ),
          );
        }

        return sendJson(res, 404, { error: `unknown route: ${tail}` });
      }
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
      const openTracked = async (ref: PrRef): Promise<SessionEntry> => {
        const entry = await sessions.open(ref);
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
        return entry;
      };
      const noteIdMatch = scoped && NOTE_ID_TAIL.exec(scoped.tail);
      if (scoped && noteIdMatch?.[1] && (req.method === "PATCH" || req.method === "DELETE")) {
        const entry = await openTracked(scoped.ref);
        const id = decodeURIComponent(noteIdMatch[1]);
        return sendJson(res, 200, await noteIdRoute(req.method, entry, id, body));
      }
      if (scoped && scoped.tail === "line-history" && req.method === "GET") {
        const entry = await openTracked(scoped.ref);
        try {
          await prepareScopes(scoped.ref, entry.session, url, body, "GET line-history");
          const known = await requireKnownRev(entry.session, url.searchParams.get("rev"));
          // The walk id hashes the start: one commit, one spelling (`B^` and B's parent's oid).
          const rev = await resolveRev(entry.session.dir, known);
          if (!rev) throw new BadRequest(`unknown revision: ${known}`);
          const path = await requireKnownPath(entry, url.searchParams.get("path"));
          let params: LineHistoryParams;
          try {
            params = parseLineHistoryParams(url, rev, path);
          } catch (error) {
            if (error instanceof LineHistoryParamError) throw new BadRequest(error.message);
            throw error;
          }
          ensureHistoryOnDemand(entry.session);
          return await serveLineHistory(res, entry.session, params, {
            correspond: correspondenceService(),
          });
        } catch (error) {
          // Blame can't run in this repository at all: the request's 400.
          if (error instanceof git.BlameConfigError && !res.headersSent) {
            throw new BadRequest(error.message);
          }
          throw error;
        }
      }
      if (scoped && scoped.tail === "raw" && req.method === "GET") {
        const entry = await openTracked(scoped.ref);
        const path = requireRepoPath(url.searchParams.get("path"));
        await prepareScopes(scoped.ref, entry.session, url, body, "GET raw");
        const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
        const buf = await git.rawBlob(rev, path, entry.session.dir);
        if (buf === null) {
          return sendJson(res, 404, { error: `file not found at ${rev}: ${path}` });
        }
        const contentType = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
        sendUntrustedBytes(
          res,
          buf,
          contentType,
          "private, immutable, max-age=31536000",
          posix.basename(path),
        );
        return;
      }
      const routeKey = scoped ? `${req.method} ${scoped.tail}` : "";
      const prRoute = scoped && prRoutes[routeKey];
      if (scoped && prRoute) {
        const entry = await openTracked(scoped.ref);
        if (writeOpContext && entry.session.ledger !== writeOpContext.ledger) {
          writeOpContext.ops.refuse(writeOpContext.id);
          return sendJson(res, 409, {
            error: responseError("this PR has another owner now; read it again").message,
            code: "stale_epoch",
            epoch: entry.session.ledger.epoch,
          });
        }
        const scopes = await prepareScopes(scoped.ref, entry.session, url, body, routeKey);
        return sendJson(
          res,
          200,
          (await prRoute(entry, scoped.ref, url, body, scopes, writeOpContext ?? undefined)) ?? {
            ok: true,
          },
        );
      }
      return await serveStatic(res, url.pathname, shell);
    } catch (error) {
      if (writeOpContext) {
        writeOpContext.ops.refuse(writeOpContext.id);
        if (error instanceof NotOwnerError) {
          const current = owners.get(
            `${scoped?.ref.owner}/${scoped?.ref.repo}`,
            scoped?.ref.number ?? 0,
          );
          return sendJson(res, 409, {
            error: responseError("this PR has another owner now; read it again").message,
            code: "stale_epoch",
            epoch: current?.epoch ?? null,
          });
        }
      }
      const { message, detail } = responseError(error);
      if (error instanceof BusyError) {
        return sendJson(res, 409, { error: message, code: "busy" });
      }
      if (error instanceof CommittedError) {
        return sendJson(res, 500, { error: message, committed: error.committed });
      }
      if (error instanceof git.RepoMissingError) {
        if (!res.headersSent) {
          const reposMatch = REPOS_PATH.exec(url.pathname);
          const ownerRepo =
            reposMatch?.[1] && reposMatch[2]
              ? { owner: reposMatch[1].toLowerCase(), repo: reposMatch[2].toLowerCase() }
              : undefined;
          return repoMissingResponse(scoped?.ref, ownerRepo);
        }
        return;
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
        error instanceof StaleScopeError ||
        error instanceof diffSearch.SearchQueryError ||
        error instanceof attachments.AttachmentError
      ) {
        const code = error instanceof BadRequest ? error.code : undefined;
        return sendJson(res, 400, {
          error: message,
          detail,
          ...(code !== undefined && { code }),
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
        };
        return sendJson(res, 409, payload);
      }
      if (error instanceof UnmanagedCloneError) {
        return sendJson(res, 409, { error: message, code: error.code });
      }
      // Network-shaped failures — a guarded route's fast OfflineError, or a
      // gh/git call that just discovered the network is gone — all map to one
      // 503 with one message, so every "you're offline" toast reads the same.
      if (error instanceof OfflineError || isNetworkError(error)) {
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
      if (error instanceof LaneBusyError) {
        return sendJson(res, 503, {
          error:
            "This repo's history download is finishing and is using the clone right now — it will be available as soon as that finishes, or stop the download in Settings → Storage.",
          code: "clone_busy",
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
        return sendJson(res, 404, { error: message, detail });
      }
      sendJson(res, 500, { error: message, detail });
    }
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  // The reconnect replay: the moment any gh call flips the tracker back
  // online (in practice the poller's 60s probe), the outbox replays through
  // the normal mutations — single-flighted inside `replayAllOutboxes`, so a
  // burst of concurrent successes still replays exactly once.
  const runReplay = () =>
    outbox.replayAllOutboxes(replayDeps, {
      stateDir: store.stateDir(),
      onSyncResult: (res) => {
        dispatch.setLastSync(res);
      },
    });

  const unsubscribeReplay = connectivity.onTransition((online) => {
    if (online) void runReplay();
  });
  // Entries left over from a previous run (the server was killed while
  // offline) replay on startup too — if GitHub is still unreachable, the
  // first dispatch fails, flips the tracker offline, and aborts cleanly.
  if (outbox.outboxCount(store.stateDir()) > 0) void runReplay();

  // Intercept server.close to terminate any open SSE streams, poller timers, and in-flight
  // refreshes immediately. In Node.js, server.close() will not fire its callback or "close"
  // event while HTTP responses remain open, so closing active SSE streams allows server
  // shutdown to proceed immediately.
  const rawClose = server.close.bind(server);
  server.close = (callback?: (err?: Error) => void): Server => {
    eventBroker.close();
    poller.stop();
    inFlightReviewRefreshes.clear();
    // The PR locks go with the server, released before `callback` runs, so a
    // server started after it (a test's restart, another worktree) owns them.
    return rawClose((err) => {
      void owners.closeAll().finally(() => {
        stopOwnerReleases();
        stopOwnerAcquires();
        callback?.(err);
      });
    });
  };

  // Never leak debounced viewed-sync timers or stale cache maps past the server
  // they were started for (tests close and discard many servers over a run).
  server.on("close", () => {
    unsubscribeReplay();
    lastCompletedFingerprints.clear();
    rollupRefreshFailing.clear();
    reviewRefreshFailing.clear();
    dispatch.stop();
    annotationsCache.clear();
  });
  // Never leave a git child writing into a cache dir the NEXT purr instance's
  // at-start sweep might rename out from under it (design §3.4.6). NOT the whole
  // story on its own: `close` does not fire while any request is still in
  // flight, so `bin/purr.ts` calls `stopAll` on the signal itself, before this —
  // see `installShutdownHandlers`. This hook still covers every OTHER way a
  // server is stopped (a test's own close, an embedder's).
  if (deepen) server.on("close", () => deepen.stopAll());
  if (unsubscribeShallowRefresh) server.on("close", unsubscribeShallowRefresh);
  server.on("close", unsubscribeReplay);
  server.on("close", () => void moveService.terminate());
  server.on("close", () => void highlightService.stop());
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  const serverAddress = server.address();
  if (serverAddress === null || typeof serverAddress === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  owners.setPort(serverAddress.port);
  const address = `http://127.0.0.1:${serverAddress.port}`;
  if (initialEntry) {
    const { session } = initialEntry;
    console.log(
      `purr — ${terminalSafe(session.repo)}#${session.pr.number}: ${terminalSafe(session.pr.title)}`,
    );
  } else if (refused.message !== undefined) {
    console.log(`purr — ${terminalSafe(refused.message)}`);
  } else {
    console.log("purr — no PR open; pick one in the UI");
  }
  console.log(`  ${address}`);
  if (open) {
    const { spawn } = await import("node:child_process");
    spawn("open", [address], { stdio: "ignore", detached: true }).unref();
  }
  serverSessions.set(server, sessions);
  serverPollers.set(server, poller);
  return server;
};
