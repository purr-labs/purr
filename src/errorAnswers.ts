// What a failed request is answered with. The server and each host's engine answer what they serve
// themselves, and both answer a failure through `answerFailure`, so one reads the same whoever
// served the request.

import { CommentConflictError, DescriptionConflictError } from "./changeWrites.ts";
import { sendJson } from "./http.ts";
import { OutcomeUnknownError } from "./changeOperations.ts";
import { NotOwnerError } from "./ledger.ts";
import { OwnedElsewhereError, OwnerBudgetError } from "./prOwners.ts";
import { MoveComparisonPendingError } from "./changeServices.ts";
import { SnapshotChangedError } from "./changeRoutes.ts";
import { isRecord, NotFound } from "./routeReads.ts";
import type { ServerResponse } from "node:http";
import * as git from "./git.ts";
import { bodyOf, responseError, type RouteScope } from "./responseErrors.ts";
import * as review from "./review.ts";
import { LineBeforeInputError } from "./lineHistory.ts";
import { BusyError, CommittedError } from "./reviewWrites.ts";
import { BadRequest } from "./scope.ts";
import { PendingReviewElsewhereError } from "./github.ts";
import { PURR_OAUTH_CLIENT_ID } from "@purr/constants";
import { isNotFoundOrInaccessible, RateLimitedError } from "./githubErrors.ts";
import { isNetworkError } from "./connectivity.ts";
import * as attachments from "./attachments.ts";
import * as outbox from "./outbox.ts";
import { MergeDisabledError, MergeRefused } from "./mergeService.ts";
import { LocalCopyGoneError, UnmanagedCloneError } from "./sessions.ts";
import * as diffSearch from "./diffSearch.ts";
import { StorageDisabledError } from "./storage.ts";
import { LaneBusyError } from "./fetchQueue.ts";
import { StaleScopeError, MoveNotFoundError } from "./moveService.ts";
import { BlocksUnavailableError, OutlineUnavailableError } from "./highlightService.ts";
import { ChangeRefusedError } from "./providers/dispatch.ts";
import {
  LocalChangeNeedsRecoveryError,
  LocalSessionStaleError,
} from "./providers/localSessions.ts";
import { unresolvedInLocalState } from "./providers/local/state.ts";
import { UnsupportedCapabilityError, UnservedOperationError } from "./providers/capabilities.ts";
import {
  LineOutsideDiffError,
  ReviewBodyRefusedError,
  ThreadNotOnChangeError,
} from "./providers/operations.ts";
import { ArtifactsUnavailableError, ArtifactVersionGoneError } from "./artifacts/errors.ts";
import {
  type MergeErrorPayload,
  type WriteRefusalCode,
  ARTIFACTS_UNAVAILABLE_CODE,
  ARTIFACT_VERSION_GONE_CODE,
  LIST_CHANGED_CODE,
} from "@purr/api-types";

/** Thrown when an outbox mutation encounters a conflict; mapped to HTTP 409. */
export class OutboxConflictError extends Error {
  constructor(message = "outbox conflict") {
    super(message);
    this.name = "OutboxConflictError";
  }
}

/**
 * The one message every not-outboxable-while-offline mutation fails with —
 * a consistent client toast instead of raw gh stderr. Exported for tests.
 */
export const OFFLINE_MESSAGE = "You're offline — GitHub is unreachable";

/**
 * A place in a list that nobody signed in now can go on from: the list has to be started over. A
 * request naming one is answered 409 with `code`, and never becomes a first page.
 */
export class ListChangedError extends Error {
  readonly code = LIST_CHANGED_CODE;
  constructor() {
    super("the list has changed: read it again from the start");
  }
}

/** Thrown when a GitHub mutation can't run offline; mapped to an HTTP 503. */
export class OfflineError extends Error {
  constructor() {
    super(OFFLINE_MESSAGE);
  }
}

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

/** The clone routes 503 with this when no `Deepener` was wired in. */
export class DeepenDisabledError extends Error {
  constructor() {
    super("background history download is disabled for this server");
  }
}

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

/** Whose account a failure is answered under, as its wording names it. */
export interface ErrorAccount {
  readonly host: string;
  /** Where its credential came from, while it is signed in. */
  readonly source: string | undefined;
  /** The login it is signed in as, or was last. */
  readonly login: string | undefined;
}

/** What answering a failure needs of whoever served the request. */
export interface FailureContext {
  readonly scope: RouteScope;
  /** Whether the request named a PR of a host. */
  readonly isPr: boolean;
  /** Null for a request naming only local changes: its answer says nothing of an account. */
  readonly account: ErrorAccount | null;
  /** The PR's owner, when its organization withholds it until the credential is authorised. */
  readonly samlOwner?: { org: string; url: string | null } | undefined;
  /** The PR's repo, on `account`'s host, for a client that knows the PR by its locator alone. */
  readonly repoPath?: string | undefined;
  /** Drops what is held of a clone found gone from the disk, before that is answered. */
  readonly forgetClone: () => void;
  /** What a failure of the network answers, whose connection it was having been told. */
  readonly unreachable: (error: unknown) => { error: string };
  readonly now: () => number;
}

/** Answers a request that failed with `error` (`answeredError`), one way whoever served it. */
export const answerFailure = (
  res: ServerResponse,
  error: unknown,
  { scope, isPr, account, samlOwner, repoPath, forgetClone, unreachable, now }: FailureContext,
): void => {
  const resp = responseError(error, {
    accountHost: account?.host ?? null,
    accountSource: account?.source,
    scope,
    login: account?.login,
    isPr,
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
  if (error instanceof ListChangedError) {
    return sendJson(res, 409, { error: message, code: error.code });
  }
  if (error instanceof outbox.OutboxSendingError || error instanceof outbox.OutboxUnreadableError) {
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
      forgetClone();
      sendJson(res, 503, {
        error: "purr's local copy of this PR is gone",
        code: "local-copy-gone",
      });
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
    return sendJson(res, 503, unreachable(error));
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
  if (error instanceof BlocksUnavailableError) {
    return sendJson(res, 503, { error: message, code: "blocks_unavailable" });
  }
  if (error instanceof LaneBusyError) {
    return sendJson(res, 503, {
      error:
        "This repo's history download is finishing and is using the clone right now — it will be available as soon as that finishes, or stop the download in Settings → Storage.",
      code: "clone_busy",
      ...(repoPath === undefined ? {} : { repo: repoPath, host: account?.host }),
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
};
