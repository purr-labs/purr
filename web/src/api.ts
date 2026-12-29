import {
  BINDING_INCARNATION_HEADER,
  GLOBAL_AI_ROUTES,
  parsePrApiPath,
  type PrLocated,
} from "@purr/api-types";

import { clientFetch, withClientHeaders } from "./lib/clientFetch.ts";
import {
  defaultRevisionOf,
  heldHosts,
  learnRevision,
  previousDefaultRevisionOf,
  soleHost,
} from "./lib/hostRevisions.ts";
import { recordRequest } from "./perfInstrumentation.ts";
import { rereadHost, rereadHostAfterChange, rereadHosts, rereadUnderWay } from "./queries/hosts.ts";

/**
 * The server's "GitHub is unreachable" rejection (HTTP 503 with an `offline`
 * marker) — distinguished so mutation failure toasts can say "you're
 * offline" consistently instead of echoing raw error text.
 */
export class OfflineError extends Error {}

export const isOfflineError = (error: unknown): error is OfflineError =>
  error instanceof OfflineError;

export const isNetworkError = (error: unknown): error is NetworkError =>
  error instanceof NetworkError;

/**
 * The local purr server itself did not answer — it is restarting, or the browser
 * has no network at all. Distinguished from every other failure because it says
 * NOTHING about the request: a bare `fetch` rejection is indistinguishable from
 * a real "this PR cannot be opened" once it has been flattened into a generic
 * Error, and callers that react by discarding state need to tell them apart.
 */
export class NetworkError extends Error {}

/**
 * A terminal 409 response for a snapshot-bound route when the requested snapshot
 * differs from the server's currently pinned snapshot.
 */
export class SnapshotChangedError extends Error {
  readonly requested: string | undefined;
  readonly current: string | undefined;
  readonly code: string = "snapshot-changed";

  constructor(requested?: string, current?: string) {
    super(`Snapshot changed from ${requested ?? "none"} to ${current ?? "none"}`);
    this.name = "SnapshotChangedError";
    this.requested = requested;
    this.current = current;
  }
}

export const isSnapshotChangedError = (error: unknown): boolean =>
  error instanceof SnapshotChangedError ||
  (error instanceof ApiError && error.code === "snapshot-changed") ||
  (typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "snapshot-changed") ||
  (error instanceof Error && error.name === "SnapshotChangedError");

/**
 * A non-ok response from purr's own server, with the status kept so callers can
 * tell "what you asked for is impossible" from "the thing this depends on failed".
 */
export class ApiError extends Error {
  readonly status: number;

  /**
   * The server's own machine-readable `code` for this rejection, when it sent
   * one (`clone_busy`, `clone_missing`, `deepen_disabled`, a merge gate…).
   * Kept because the server's copy has to serve every caller — "it will be
   * available as soon as that finishes" — while the UI knows whether the user
   * is opening a PR or refreshing one, and can say so.
   */
  readonly code: string | undefined;
  readonly committed: number | undefined;
  readonly epoch: number | undefined;

  /**
   * The whole error body, so a refusal's structured fields reach the caller —
   * a merge refusal's `operation` and `box`, for one.
   */
  readonly payload: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code?: string,
    committed?: number,
    epoch?: number,
    payload: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.committed = committed;
    this.epoch = epoch;
    this.payload = payload;
  }
}

/**
 * The one rejection that is neither a failure nor an offline: this repo's
 * history download is in its final fetch and holds the clone, so nothing was
 * attempted and the very same request works once it finishes (or is stopped).
 */
export const isCloneBusyError = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "clone_busy";

/**
 * Whether a failure is transient — something upstream is unreachable or refusing
 * us — rather than a verdict on the thing being requested. Callers that destroy
 * state on failure (closing a PR tab, say) must not act on a transient one:
 * retrying is the right answer, not forgetting.
 *
 * ANY 5xx from purr's own server counts, and that breadth is deliberate. purr
 * validates requests itself and answers a genuinely bad PR ref with a 400 or 404;
 * it only reaches a 500 when a `gh`/git call it depends on failed in a way it did
 * not recognise. `connectivity.ts` classifies stderr against a fixed list of
 * network-shaped strings, so the failures NOT on that list — an expired token, a
 * rate limit, a 502 from GitHub's edge — used to arrive as a generic 500 and be
 * read as "this PR cannot be opened". Every open tab then hit the same systemic
 * failure in turn, and the whole strip was closed and the empty result persisted.
 * "GitHub answered but rejected us" is no more a verdict on a PR than "GitHub is
 * unreachable" is.
 */
/**
 * The PR's state is another purr process's (`owned_elsewhere`), this server
 * is letting it go (`owner_changed`), or it holds too many PRs to take one
 * more (`owner_budget`): review-revision spec §2.5. None is a verdict on the
 * PR, and each says what to do in its message.
 */
export const isOwnershipError = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === "owned_elsewhere" ||
    error.code === "owner_changed" ||
    error.code === "owner_budget");

/** This server is letting the PR go: reading again acquires it afresh. */
export const isOwnerChanged = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "owner_changed";

/**
 * GitHub's rate limit, or purr's own budget during its cooldown (429): a
 * temporary condition, never a verdict on what was asked for, but one that
 * asking again at once cannot lift.
 */
export const isRateLimitedError = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 429;

export const isTransientError = (error: unknown): boolean =>
  error instanceof OfflineError ||
  error instanceof NetworkError ||
  isRateLimitedError(error) ||
  (error instanceof ApiError && error.status >= 500);

/**
 * Whether a rate limit is still in force: until the `resetAt` the server
 * named (the deadline its budget enforces). False once it has passed, or
 * when none was named.
 */
export const isRateLimitActive = (error: unknown, nowMs: number = Date.now()): boolean => {
  if (!(error instanceof ApiError) || !isRateLimitedError(error)) return false;
  const resetAt = error.payload.resetAt;
  const liftsAt = typeof resetAt === "string" ? Date.parse(resetAt) : Number.NaN;
  return Number.isFinite(liftsAt) && nowMs < liftsAt;
};

/** A failed read worth asking again straight away: transient, but not a rate limit. */
export const isQuickRetryable = (error: unknown): boolean =>
  (isTransientError(error) && !isRateLimitedError(error)) || error instanceof IncarnationEndedError;

export class DiscardedResponseError extends Error {
  constructor(message = "Response discarded: account revision mismatch") {
    super(message);
    this.name = "DiscardedResponseError";
  }
}

/**
 * `acting` is a PR's own `…/acting` route: its answer names the PR's revision
 * (header and payload must agree) and never moves its server's. `authMutation`
 * changes a server's accounts. `install` is no account's: what the server is
 * told of the window, what a locator or a link names, the clones on this
 * machine, what of usage is reported, who answers AI questions, the snapshots
 * of the servers, which say every account's revision themselves
 * (`adoptHosts`), and the lists over every server, which say the accounts each
 * was read as (`readParts`).
 */
export type AdoptionKind = "authMutation" | "acting" | "install" | "normal";

export type AdoptionResult =
  | { decision: "adopt"; revision: string }
  | { decision: "discard+resync"; message: string }
  | { decision: "discard"; message: string }
  | { decision: "pass" };

/**
 * Every path that names no server by design, with those of who answers AI questions
 * (`GLOBAL_AI_ROUTES`): any other has to (`assertNamesServer`).
 */
const INSTALL_PATH =
  /^\/api\/(?:launch|presence|hosts(?:\/[^/]+(?:\/retry)?)?|lists\/[^/]+|pr\/open|prs\/resolve|scopes\/resolve|asset-urls|whitespace-mode|storage(?:\/policy|\/cleanup)?|ui-state(?:\/.+)?|usage(?:\/notice)?)$/;

/** `/api/hosts/<host>/<tail>`: a route of one server's own. */
const HOST_PATH = /^\/api\/hosts\/([^/]+)\/(.+)$/;

const pathnameOf = (path: string): string => {
  try {
    return new URL(path, "http://localhost").pathname;
  } catch {
    return path;
  }
};

/** The server a path names, and what follows it; null for a path that names none. */
const hostPathOf = (path: string): { host: string; tail: string } | null => {
  const [, segment, tail] = HOST_PATH.exec(pathnameOf(path)) ?? [];
  return segment === undefined || tail === undefined
    ? null
    : { host: decodeURIComponent(segment), tail };
};

/**
 * Refuses a path that should say which server it is of and doesn't: its answer could be any
 * server's, so no account could be checked for it.
 */
const assertNamesServer = (path: string, kind: AdoptionKind): void => {
  const pathname = pathnameOf(path);
  if (kind === "install" || hostPathOf(path) !== null || parsePrApiPath(pathname) !== null) return;
  throw new Error(`${pathname} names no server`);
};

export const pathKindOf = (path: string): AdoptionKind => {
  const pathname = pathnameOf(path);
  if (INSTALL_PATH.test(pathname) || pathname.startsWith(GLOBAL_AI_ROUTES)) return "install";
  const tail = hostPathOf(path)?.tail;
  // Which accounts gh has is read, and changes none.
  if (tail?.startsWith("auth/") && tail !== "auth/gh-accounts") return "authMutation";
  return parsePrApiPath(pathname)?.tail === "acting" ? "acting" : "normal";
};

export const adoptionOf = (
  kind: AdoptionKind,
  requestRev: string | null,
  responseRev: string | null,
  payloadRev: string | null,
  currentRev: string | null,
): AdoptionResult => {
  if (kind === "acting") {
    if (responseRev !== null && payloadRev !== null && responseRev !== payloadRev) {
      return {
        decision: "discard",
        message: "Response discarded: account revision mismatch between header and payload",
      };
    }
    return { decision: "pass" };
  }

  if (kind === "install") return { decision: "pass" };

  if (kind === "authMutation") {
    const said = responseRev ?? payloadRev;
    // The account it says may be known already: a snapshot taken after the write can arrive
    // before the write's own answer. Any other account than that one is a later change's.
    if (requestRev !== currentRev && said !== currentRev) {
      return {
        decision: "discard",
        message: "Response discarded: account changed during authentication",
      };
    }
    if (responseRev !== null && payloadRev !== null && responseRev !== payloadRev) {
      return {
        decision: "discard",
        message: "Response discarded: account revision mismatch between header and payload",
      };
    }
    return said !== null && said !== currentRev
      ? { decision: "adopt", revision: said }
      : { decision: "pass" };
  }

  // kind === "normal"
  if (responseRev === null) {
    return { decision: "pass" };
  }
  if (requestRev === null && currentRev === null) {
    return { decision: "adopt", revision: responseRev };
  }
  if (responseRev !== requestRev || responseRev !== currentRev) {
    if (requestRev === currentRev) {
      return {
        decision: "discard+resync",
        message: "Response discarded: account revision mismatch",
      };
    }
    return {
      decision: "discard",
      message: "Response discarded: account revision mismatch",
    };
  }
  return { decision: "pass" };
};

/**
 * What the api layer asks the tab-identity layer (`queries/acting.ts`) about a
 * PR, keyed by its locator. Installed once at startup; without it a PR's
 * requests and keys go under the only server's default account and name no
 * identity, as before tabs had identities (the web tests that do not exercise
 * identities run that way).
 */
export interface PrScopeResolver {
  /** The server the change is on; null while no ref the client holds says. */
  hostOf(pr: string): string | null;
  /** Whether the change is opened as a GitHub account; undefined while no ref the client holds says. */
  needsAccountOf(pr: string): boolean | undefined;
  /** `needsAccountOf`, asking the server when no held ref says; rejects as any read would. */
  ensureRef(pr: PrLocated): Promise<boolean>;
  /** The PR's revision from its acting answer; null while there is none. */
  revisionOf(pr: string): string | null;
  /** The revision the PR was served under before its current one; null until it changed. */
  previousRevisionOf(pr: string): string | null;
  /** The identity id the PR's tab is served as; null names none (an unbound PR). */
  identityOf(pr: string): string | null;
  /**
   * Whether the PR's answer carries an unanswered notice (a routing guess or a
   * re-route, spec §8.1/§8.2): its reads name no identity, so a server that
   * lost the binding routes the PR again and its first write still asks; its
   * writes still name it.
   */
  isGuess(pr: string): boolean;
  /**
   * The PR's binding incarnation from its acting answer (`X-Purr-Incarnation`); null while
   * there is none. Only the acting answer moves it, never a content answer.
   */
  incarnationOf(pr: string): string | null;
  /** Resolves once the PR's acting answer is current (fetched, or re-read). */
  ensure(pr: PrLocated): Promise<void>;
  /** Reads the PR's acting answer again, fresh, and resolves once it is current. */
  refresh(pr: PrLocated): Promise<void>;
  /** Re-reads the PR's acting answer: the per-PR form of `rereadHost`. */
  stale(pr: string): void;
}

let prScope: PrScopeResolver | null = null;

/** Installs the tab-identity layer's resolver; returns the uninstall. */
export const setPrScopeResolver = (resolver: PrScopeResolver): (() => void) => {
  prScope = resolver;
  return () => {
    if (prScope === resolver) prScope = null;
  };
};

/** The server `pr`'s change is on; null while nothing the client holds says. */
export const hostOfPr = (pr: string): string | null => prScope?.hostOf(pr) ?? soleHostName();

/** Whether PR requests and keys are scoped to each PR's acting answer. */
export const isPrScoped = (): boolean => prScope !== null;

/** The only server's name, for a path or a PR that names none; null while there isn't just one. */
const soleHostName = (): string | null => soleHost()?.entry.host ?? null;

const revisionOfHost = (host: string | null): string | null =>
  host === null ? null : defaultRevisionOf(host);

/**
 * The revision a PR's keys and requests go under: its acting answer's when PR
 * scoping is installed, else the only server's default account's.
 */
export const revisionOfPr = (pr: string): string | null =>
  prScope ? prScope.revisionOf(pr) : revisionOfHost(soleHostName());

/** The revision a PR's keys went under before the present one. */
export const previousRevisionOfPr = (pr: string): string | null => {
  if (prScope) return prScope.previousRevisionOf(pr);
  const host = soleHostName();
  return host === null ? null : previousDefaultRevisionOf(host);
};

/** The PR's binding incarnation from its acting answer; null while none, or unscoped. */
export const incarnationOfPr = (pr: string): string | null =>
  prScope ? prScope.incarnationOf(pr) : null;

/**
 * The binding a write gesture goes under, captured once when the gesture starts: the PR's
 * revision (the account it acts as) and its binding incarnation. Every request of the gesture
 * names it (`X-Purr-Account`, `X-Purr-Incarnation`) and the server refuses one the PR no longer
 * acts as; a write that waits before it is sent (the review queue's) is not sent at all once it
 * is not `current`. Its outcome is settled as the gesture's own, whatever the PR is bound to by
 * then.
 */
export interface WriteBinding {
  readonly pr: string;
  readonly revision: string | null;
  readonly incarnation: string | null;
  /** The identity it acts as; null for an unbound PR, or unscoped. */
  readonly identityKey: string | null;
  /** Whether the PR still acts as this binding. */
  readonly current: () => boolean;
}

/** The PR's binding now, for a write gesture starting now. */
export const captureWriteBinding = (pr: string): WriteBinding => {
  const revision = revisionOfPr(pr);
  const incarnation = incarnationOfPr(pr);
  return {
    pr,
    revision,
    incarnation,
    identityKey: prScope ? prScope.identityOf(pr) : null,
    current: () => revisionOfPr(pr) === revision && incarnationOfPr(pr) === incarnation,
  };
};

/**
 * A PR response's adoption: it is compared with the revision its request went
 * under and with the PR's revision now, never with its server's default
 * account's, and it never moves that one. With no acting answer to compare (it
 * could not be read) the response passes, and the PR route answers for itself.
 */
export const prAdoptionOf = (
  requestRev: string | null,
  responseRev: string | null,
  currentPrRev: string | null,
): "pass" | "discard+stale" | "discard" => {
  if (responseRev === null) return "pass";
  if (requestRev === null && currentPrRev === null) return "pass";
  if (responseRev === requestRev && responseRev === currentPrRev) return "pass";
  // A request already behind the PR's revision has been re-read for: only drop it.
  return requestRev === currentPrRev ? "discard+stale" : "discard";
};

/**
 * Reads the accounts of `host` again, or of every server while none is known
 * by name, and resolves once they are held, or can't be read: what asked for
 * it says what became of its own request, never of this one.
 */
const resync = async (host: string | null): Promise<void> => {
  if (host === null) rereadHosts();
  else await rereadHost(host).catch(() => {});
};

/**
 * Asks the user to confirm a credential source (spec §13) and resolves true
 * once Keep has confirmed it on the server, false for any other answer.
 * `pr` is the PR whose write was refused: the question is about that PR's
 * tab identity, by login; null for any other write (the active identity).
 * Registered by the UI that can ask (the source confirmation dialog); writes
 * refused while none is registered fail with the server's refusal.
 */
type UnconfirmedWriteHandler = (pr: PrLocated | null, host: string | null) => Promise<boolean>;
let unconfirmedWriteHandler: UnconfirmedWriteHandler | null = null;

/** Registers who answers a write refused with 409 `account-unconfirmed`; returns the unregister. */
export const setUnconfirmedWriteHandler = (handler: UnconfirmedWriteHandler): (() => void) => {
  unconfirmedWriteHandler = handler;
  return () => {
    if (unconfirmedWriteHandler === handler) unconfirmedWriteHandler = null;
  };
};

/**
 * Asks who posts a PR write the server refused with 409 `identity-unanswered`
 * (spec §8.2: the tab has an unanswered identity notice). Resolves true once
 * Post as has kept the identity (the write is retried once, under its original
 * revision), false for Switch (the tab switches; the write is discarded, never
 * re-routed) or Cancel.
 */
type UnansweredWriteHandler = (pr: PrLocated) => Promise<boolean>;
let unansweredWriteHandler: UnansweredWriteHandler | null = null;

/** Registers who answers a write refused with 409 `identity-unanswered`; returns the unregister. */
export const setUnansweredWriteHandler = (handler: UnansweredWriteHandler): (() => void) => {
  unansweredWriteHandler = handler;
  return () => {
    if (unansweredWriteHandler === handler) unansweredWriteHandler = null;
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The PR a scoped request is about, as the resolver that scoped it knows it. */
interface ScopedPr {
  ref: PrLocated;
  key: string;
  /** Whether it is opened as a GitHub account; undefined until a held ref or the server says. */
  needsAccount: boolean | undefined;
  resolver: PrScopeResolver;
}

interface ExecutedFetch {
  response: Response;
  requestRevision: string | null;
  /** The binding incarnation a write named; null for a read, or a write that named none. */
  requestIncarnation: string | null;
  responseRevision: string | null;
  responseIncarnation: string | null;
  pathKind: AdoptionKind;
  isNonGet: boolean;
  /** Whether it is a read that may be dropped or asked again (`isRetryableScopedRead`). */
  isRead: boolean;
  /** The PR this request is scoped to; null for any other request or with no scoping installed. */
  pr: ScopedPr | null;
  /** The server it is of: its path's, its PR's, or the only one; null while that isn't known. */
  host: string | null;
  /** `host` as known now, for a request sent before any server was. */
  hostNow: () => string | null;
}

/** The server an answer is of: the one its request went to, or, when none was known then, now. */
const hostOfAnswer = ({ host, hostNow }: ExecutedFetch): string | null => host ?? hostNow();

/**
 * The PR of a PR-scoped path while PR scoping is installed: the locator the
 * path names, which is the tab's own key.
 */
const scopedPrOf = (path: string): ScopedPr | null => {
  const resolver = prScope;
  if (resolver === null) return null;
  const parsed = parsePrApiPath(pathnameOf(path));
  if (!parsed) return null;
  return {
    ref: { locator: parsed.locator },
    key: parsed.locator,
    needsAccount: resolver.needsAccountOf(parsed.locator),
    resolver,
  };
};

/** The binding a write names: its revision (`X-Purr-Account`) and incarnation (`X-Purr-Incarnation`). */
type SentBinding = Pick<WriteBinding, "revision" | "incarnation">;

/**
 * A PR write goes under `binding`, its gesture's (a retried write's: the one it first went out
 * under), else the PR's binding as the write is issued; a part of it that names none (no acting
 * answer then) is the PR's at send. The server refuses it once that binding is no longer the
 * PR's (`account-changed`, `rebound`): nothing here checks it again.
 * Any other write goes under its server's default account as it was issued, and is refused in the
 * same way once that has changed.
 *
 * A PR path (while scoping is installed) waits for the PR's acting answer,
 * except `…/acting` itself, then names the PR's identity in `X-Purr-Identity`
 * (on a read, unless the PR's answer is an unanswered guess) and, on a write,
 * its binding in `X-Purr-Account` and `X-Purr-Incarnation`.
 */
const executeFetch = async (
  path: string,
  options?: RequestInit,
  binding?: SentBinding,
  { rethrowAbort = false }: { rethrowAbort?: boolean } = {},
): Promise<ExecutedFetch> => {
  const method = (options?.method ?? "GET").toUpperCase();
  const isNonGet = method !== "GET" && method !== "HEAD";
  const isRead = isRetryableScopedRead(path, isNonGet);
  const pathKind = pathKindOf(path);
  assertNamesServer(path, pathKind);
  const pr = pathKind === "install" ? null : scopedPrOf(path);
  const hostNow = (): string | null =>
    pr !== null ? pr.resolver.hostOf(pr.key) : (hostPathOf(path)?.host ?? soleHostName());
  // The binding the caller issued this request under, read before any wait: its keys were
  // built with it, and its account is the one the user saw. A change that needs no account was
  // issued under none.
  const issued: SentBinding =
    binding ??
    (pr !== null
      ? {
          revision: pr.needsAccount !== false ? pr.resolver.revisionOf(pr.key) : null,
          incarnation: pr.resolver.incarnationOf(pr.key),
        }
      : { revision: revisionOfHost(hostNow()), incarnation: null });

  // While its own server's accounts are read again, a request waits to know whether the one it
  // was issued under still is. When they can't be read, the request's own answer says.
  // Another server's keep nothing waiting, and what is no account's waits for none.
  if (pathKind !== "install") {
    const waitsFor = hostNow();
    const underWay = waitsFor === null ? null : rereadUnderWay(waitsFor);
    if (underWay !== null) await underWay.catch(() => {});
  }
  // As a PR's read below: its answer would be another account's than the one its key names.
  if (
    pr === null &&
    isRead &&
    issued.revision !== null &&
    revisionOfHost(hostNow()) !== issued.revision
  ) {
    throw new DiscardedResponseError("Request discarded: the account changed");
  }
  if (pr !== null && pathKind !== "acting") {
    // A change no held ref names (an inbox target, a detached commit) is
    // learned before anything of an account is asked for it. Its acting read
    // learns it for itself (`actingQuery`).
    if (pr.needsAccount === undefined) {
      pr.needsAccount = await pr.resolver.ensureRef(pr.ref);
    }
    if (pr.needsAccount) {
      await pr.resolver.ensure(pr.ref);
      // A read never goes out under a revision or a binding it did not start with: the PR's
      // acting answer moved while it waited, so it is discarded (its views re-key and ask
      // again). Checked here, after the last wait, right before it is sent.
      const incarnation = pr.resolver.incarnationOf(pr.key);
      if (
        isRead &&
        ((issued.revision !== null && pr.resolver.revisionOf(pr.key) !== issued.revision) ||
          (issued.incarnation !== null &&
            incarnation !== null &&
            incarnation !== issued.incarnation))
      ) {
        throw new DiscardedResponseError("Request discarded: the tab's account changed");
      }
    }
  }

  const host = hostNow();
  const defaultRevision = revisionOfHost(host);
  const noAccount = pathKind === "install" || (pr !== null && pr.needsAccount === false);
  const requestRevision = noAccount
    ? null
    : isNonGet && issued.revision !== null
      ? issued.revision
      : pr !== null
        ? pr.resolver.revisionOf(pr.key)
        : defaultRevision;
  const requestIncarnation =
    noAccount || !isNonGet || pr === null
      ? null
      : (issued.incarnation ?? pr.resolver.incarnationOf(pr.key));
  // Read after the wait: a read queued behind an acting re-read that answered
  // the notice names the identity. While a notice is unanswered (guess or
  // re-route), reads name none: naming the id would bind it concretely on a
  // server that lost the binding (a restart), unasked. Writes always name it
  // (an unrouted PR routes first on a write, and `PUT …/acting` checks the
  // tab's identity).
  const identity =
    pr !== null && !noAccount && (isNonGet || !pr.resolver.isGuess(pr.key))
      ? pr.resolver.identityOf(pr.key)
      : null;
  // A PR write with no acting answer (it could not be read) still names its
  // server's default account, so the server answers as before (401 signed-out, 409
  // account-changed) rather than refusing a header-less write. Only the
  // header: the response is still adopted against the PR's revision.
  const accountHeader = noAccount
    ? null
    : (requestRevision ?? (pr !== null ? defaultRevision : null));

  const headers = withClientHeaders(options?.headers);
  if (options?.body && !headers["content-type"] && !headers["Content-Type"]) {
    headers["content-type"] = "application/json";
  }
  if (identity !== null) {
    headers["X-Purr-Identity"] = identity;
  }
  if (isNonGet && accountHeader !== null) {
    headers["X-Purr-Account"] = accountHeader;
    if (requestIncarnation !== null) headers[BINDING_INCARNATION_HEADER] = requestIncarnation;
  }

  let response: Response;
  try {
    if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
      recordRequest(options?.method ?? "GET", path);
    }
    response = await clientFetch(path, { ...options, headers });
  } catch (cause) {
    if (rethrowAbort && options?.signal?.aborted) throw cause;
    throw new NetworkError("purr is not responding", { cause });
  }

  const responseRevision = response.headers?.get?.("x-purr-account") ?? null;
  const responseIncarnation = response.headers?.get?.(BINDING_INCARNATION_HEADER) ?? null;
  return {
    response,
    requestRevision,
    requestIncarnation,
    responseRevision,
    responseIncarnation,
    pathKind,
    isNonGet,
    isRead,
    pr,
    host,
    hostNow,
  };
};

/**
 * A PR request that went under a server's default account (it serves the PR,
 * as with one identity) learned that the account changed: that server's
 * accounts are read again, as before tabs had identities. `awaitResync` is
 * false for a stream, which never held its consumer for it.
 */
const resyncIfDefaultServed = async (
  requestRevision: string | null,
  awaitResync: boolean,
): Promise<void> => {
  // A revision is one account's of one server, so it names the server too.
  const served = heldHosts()?.hosts.find(({ revision }) => revision === requestRevision);
  if (served === undefined) return;
  const resynced = resync(served.entry.host);
  if (awaitResync) await resynced;
};

/**
 * Whether a request is a read, as its PR's binding moving treats one: dropped if the binding
 * moved before it was sent, and asked again (or dropped) after `identity-changed` and
 * `binding-gone`, where a write fails with the refusal. Every GET, and the scoped reads sent as
 * POST (a repo's highlighting, an artifact search or load). Minting (`asset-urls`) is not: it
 * names the content's incarnation, so it is minted again only once that content is read again.
 */
const isRetryableScopedRead = (path: string, isNonGet: boolean): boolean => {
  if (!isNonGet) return true;
  const parsed = parsePrApiPath(pathnameOf(path));
  if (!parsed) return false;
  if (parsed.tail === "artifacts/search" || parsed.tail === "artifacts/load") return true;
  return (
    parsed.tail.startsWith("repo/") &&
    (parsed.tail.endsWith("/highlight/bulk") || parsed.tail.endsWith("/highlight/snippets"))
  );
};

/**
 * A scoped answer read under another binding incarnation than the tab's: dropped, never
 * adopted. Retried (`isQuickRetryable`), so its query reads again under the current one.
 */
export class IncarnationEndedError extends DiscardedResponseError {
  constructor(message = "Response discarded: its binding has ended") {
    super(message);
    this.name = "IncarnationEndedError";
  }
}

/** Throws `IncarnationEndedError` when `answered` is not the PR's current incarnation. */
const assertIncarnationCurrent = (pr: ScopedPr, answered: string | null): void => {
  const current = pr.resolver.incarnationOf(pr.key);
  if (answered !== null && current !== null && answered !== current) {
    throw new IncarnationEndedError();
  }
};

/**
 * Compares a PR answer's binding incarnation with the tab's. On a mismatch the PR's acting
 * answer is asked again, once (the tab may be the one behind); an answer whose incarnation is
 * still not the tab's then is dropped.
 */
const adoptIncarnation = async (pr: ScopedPr, answered: string | null): Promise<void> => {
  const current = pr.resolver.incarnationOf(pr.key);
  if (answered === null || current === null || answered === current) return;
  await pr.resolver.refresh(pr.ref);
  assertIncarnationCurrent(pr, answered);
};

/**
 * Applies the adoption rule to a response, throwing `DiscardedResponseError`
 * when it is discarded. A response of a server's own is compared with its
 * default account; a mismatch reads that server again, and an auth write's
 * answer is followed by a read of what the accounts are after it, for the
 * answer itself has no number to order it by. A PR response is compared with
 * its PR's current incarnation and revision: an incarnation mismatch re-asks
 * the PR's acting answer once and drops the response if its incarnation is
 * still not current; a revision mismatch re-reads that PR's acting answer (and
 * its server's accounts when default-served).
 */
const adoptResponse = async (
  fetched: ExecutedFetch,
  payloadRev: string | null,
  awaitResync = true,
): Promise<void> => {
  const { pr, pathKind, requestRevision, responseRevision, responseIncarnation } = fetched;
  if (pr !== null && pr.needsAccount === false) return;
  if (pr !== null && pathKind !== "acting") {
    await adoptIncarnation(pr, responseIncarnation);
    const decision = prAdoptionOf(
      requestRevision,
      responseRevision,
      pr.resolver.revisionOf(pr.key),
    );
    if (decision === "pass") return;
    if (decision === "discard+stale") {
      pr.resolver.stale(pr.key);
      await resyncIfDefaultServed(requestRevision, awaitResync);
    }
    throw new DiscardedResponseError();
  }
  const host = hostOfAnswer(fetched);
  const adoption = adoptionOf(
    pathKind,
    requestRevision,
    responseRevision,
    payloadRev,
    revisionOfHost(host),
  );
  if (adoption.decision === "discard+resync" || adoption.decision === "discard") {
    if (adoption.decision === "discard+resync") {
      const resynced = resync(host);
      if (awaitResync) await resynced;
    }
    throw new DiscardedResponseError(adoption.message);
  }
  if (host === null) return;
  if (pathKind === "authMutation") {
    // Its outcome stands whether or not the accounts can be read now: the next poll reads them.
    await rereadHostAfterChange(host).catch(() => {});
  } else if (adoption.decision === "adopt" && learnRevision(host, adoption.revision)) {
    // The server is ready, then, which the page was not told yet.
    rereadHosts();
  }
};

/**
 * A PR request the server refused with 409 `identity-changed`: the tab named
 * an identity the PR is no longer bound to. The PR's acting answer is re-read
 * either way. A read then goes again, once, when the PR's revision still is
 * the one it went under (only the identity it names changed); when the
 * revision moved, the read is discarded instead — its answer belongs under
 * the new revision's key, which the PR's views re-key to and fetch, and
 * keeping it under the old key would mix revisions. A write is never sent
 * again as another identity (AGENTS.md §6): it fails with the server's
 * refusal (a review write's op is marked refused). A default-served PR's
 * refusal resyncs the account too, as a mismatch does: its one identity was
 * replaced outside this window.
 */
const identityChanged = async (
  fetched: ExecutedFetch,
  payload: Record<string, unknown> | undefined,
  path: string,
  awaitResync = true,
): Promise<"retry" | "not-changed"> => {
  const { pr, pathKind, isRead, requestRevision, response } = fetched;
  if (
    pr === null ||
    pr.needsAccount === false ||
    pathKind === "acting" ||
    response.status !== 409 ||
    payload?.code !== "identity-changed"
  )
    return "not-changed";
  pr.resolver.stale(pr.key);
  await resyncIfDefaultServed(requestRevision, awaitResync);
  // The server's refusal itself, not a discard: the write failed, visibly.
  if (!isRead) throw failureOf(response.status, payload, path);
  await pr.resolver.ensure(pr.ref);
  if (pr.resolver.revisionOf(pr.key) === requestRevision) return "retry";
  throw new DiscardedResponseError("Response discarded: the tab's identity changed");
};

/**
 * A scoped read refused with 409 `binding-gone`: re-asks the PR's acting answer
 * (forced fresh, which routes a binding) and retries the read once. A second
 * `binding-gone` surfaces as the read's error.
 */
const bindingGone = async (
  fetched: ExecutedFetch,
  payload: Record<string, unknown> | undefined,
): Promise<"retry" | "not-gone"> => {
  const { pr, pathKind, isRead, requestRevision, response } = fetched;
  if (
    pr === null ||
    pathKind === "acting" ||
    response.status !== 409 ||
    payload?.code !== "binding-gone" ||
    !isRead
  ) {
    return "not-gone";
  }
  await pr.resolver.refresh(pr.ref);
  if (requestRevision !== null && pr.resolver.revisionOf(pr.key) !== requestRevision) {
    throw new DiscardedResponseError("Response discarded: the tab's binding changed");
  }
  return "retry";
};

const readFailurePayload = async (
  response: Response,
): Promise<Record<string, unknown> | undefined> => {
  if (response.ok) return undefined;
  try {
    const rawPayload: unknown = await response.json();
    return isRecord(rawPayload) ? rawPayload : undefined;
  } catch {
    return undefined;
  }
};

export interface ApiResponseWithIncarnation<T> {
  data: T;
  incarnation: string | null;
}

/** A request; a write goes under `binding`, its gesture's, when it names one (`executeFetch`). */
export const api = <T = unknown>(
  path: string,
  options?: RequestInit,
  binding?: WriteBinding,
): Promise<T> => requestWithMeta<T>(path, options, binding).then((res) => res.data);

export const apiWithIncarnation = <T = unknown>(
  path: string,
  options?: RequestInit,
  binding?: WriteBinding,
): Promise<ApiResponseWithIncarnation<T>> => requestWithMeta<T>(path, options, binding);

/**
 * The binding incarnation content was read under, kept on its cached answer (its
 * `X-Purr-Incarnation`): the images in it are minted under that one. Null when the answer
 * named none (a change no account serves); absent on an answer that did not record it,
 * whose images then wait for a re-read.
 */
export interface ContentIncarnation {
  readonly incarnation?: string;
}

/** The binding incarnation a loaded content answer was read under; null when it was read unbound. */
export const incarnationOf = (answer: object): string | null =>
  "incarnation" in answer && typeof answer.incarnation === "string" ? answer.incarnation : null;

/**
 * `api` for content: the answer, carrying the incarnation it was read under
 * (`ContentIncarnation`) when the server stamped one.
 */
export const apiContent = async <T extends object>(
  path: string,
  options?: RequestInit,
): Promise<T & ContentIncarnation> => {
  const { data, incarnation } = await requestWithMeta<T>(path, options);
  return incarnation === null ? data : { ...data, incarnation };
};

/**
 * `api`, where `confirmed` marks the one retry after a source confirmation (sent under the
 * binding the write first went out under) and `retried` the one retry of a read after its PR's
 * identity or binding changed.
 */
const requestWithMeta = async <T>(
  path: string,
  options: RequestInit | undefined,
  binding?: SentBinding,
  retried = false,
  confirmed = false,
): Promise<ApiResponseWithIncarnation<T>> => {
  const fetched = await executeFetch(path, options, binding);
  const { response, requestRevision, requestIncarnation, responseIncarnation, pathKind } = fetched;
  const { isNonGet, pr } = fetched;
  const sent: SentBinding = { revision: requestRevision, incarnation: requestIncarnation };

  // A 204 carries nothing to parse — an acknowledgement, say.
  const rawPayload: unknown = response.status === 204 ? undefined : await response.json();
  const payload = isRecord(rawPayload) ? rawPayload : undefined;
  options?.signal?.throwIfAborted();

  if (!retried && (await identityChanged(fetched, payload, path)) === "retry") {
    return requestWithMeta<T>(path, options, binding, true, confirmed);
  }
  if (!retried && (await bindingGone(fetched, payload)) === "retry") {
    return requestWithMeta<T>(path, options, binding, true, confirmed);
  }

  const payloadRev = typeof payload?.revision === "string" ? payload.revision : null;
  try {
    await adoptResponse(fetched, payloadRev);
  } catch (error) {
    // A PR write the server refused for the binding it went under (`executeFetch`) answers its
    // gesture, whatever the PR is bound to now: nothing of it ran, and its adoption re-read the
    // PR's binding.
    const refusedBinding =
      pr !== null &&
      isNonGet &&
      (payload?.code === "account-changed" || payload?.code === "rebound");
    if (!refusedBinding || !(error instanceof DiscardedResponseError)) throw error;
  }

  if (!response.ok) {
    if (payload === undefined) throw new ApiError("request failed", response.status);
    const revisionNow = (): string | null =>
      pr !== null ? pr.resolver.revisionOf(pr.key) : revisionOfHost(hostOfAnswer(fetched));
    if (
      response.status === 409 &&
      payload.code === "account-unconfirmed" &&
      isNonGet &&
      pathKind === "normal" &&
      pr?.needsAccount !== false &&
      !confirmed &&
      unconfirmedWriteHandler !== null
    ) {
      const ask = unconfirmedWriteHandler;
      return retryAfterConfirmation<T>(
        () => ask(pr?.ref ?? null, hostOfAnswer(fetched)),
        path,
        options,
        sent,
        revisionNow,
      );
    }
    if (
      response.status === 409 &&
      payload.code === "identity-unanswered" &&
      isNonGet &&
      pr !== null &&
      pr.needsAccount !== false &&
      !confirmed &&
      unansweredWriteHandler !== null
    ) {
      const ask = unansweredWriteHandler;
      return retryAfterConfirmation<T>(() => ask(pr.ref), path, options, sent, revisionNow);
    }
    throw failureOf(response.status, payload, path);
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { data: rawPayload as T, incarnation: responseIncarnation };
};

/**
 * A write the server refused until the user answers a question — the
 * identity's source is not confirmed yet (spec §13), or the PR's tab was
 * re-routed (spec §8.2): asks once (the question every concurrent write of
 * the same subject shares), then retries the same request once, under its
 * ORIGINAL binding (`sent`).
 * A write is never retried for another account (AGENTS.md §6.1): a write
 * from an account that is no longer current is discarded without asking,
 * and any answer but Keep, or an account change while asking, discards it.
 * `revisionNow` is the revision the write's scope has now: its PR's for a PR
 * write, its server's default account's otherwise.
 */
const retryAfterConfirmation = async <T>(
  ask: () => Promise<boolean>,
  path: string,
  options: RequestInit | undefined,
  sent: SentBinding,
  revisionNow: () => string | null,
): Promise<ApiResponseWithIncarnation<T>> => {
  if (revisionNow() !== sent.revision) {
    throw new DiscardedResponseError("Write discarded: account changed while it was in flight");
  }
  const confirmed = await ask();
  if (!confirmed) {
    throw new DiscardedResponseError("Write discarded: the GitHub account was not confirmed");
  }
  if (revisionNow() !== sent.revision) {
    throw new DiscardedResponseError("Write discarded: account changed before it was confirmed");
  }
  return requestWithMeta<T>(path, options, sent, false, true);
};

export const apiBytes = async (
  path: string,
  options?: RequestInit,
  maxBytes?: number,
  retried = false,
): Promise<Uint8Array> => {
  const fetched = await executeFetch(path, options);
  const { response } = fetched;
  const payload = await readFailurePayload(response);

  if (!retried && (await identityChanged(fetched, payload, path)) === "retry") {
    return apiBytes(path, options, maxBytes, true);
  }
  if (!retried && (await bindingGone(fetched, payload)) === "retry") {
    return apiBytes(path, options, maxBytes, true);
  }
  await adoptResponse(fetched, null);

  if (!response.ok) {
    if (payload === undefined) throw new ApiError("request failed", response.status);
    throw failureOf(response.status, payload, path);
  }

  if (maxBytes !== undefined) {
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null) {
      const length = Number(contentLength);
      if (!Number.isNaN(length) && length > maxBytes) {
        throw new ApiError("File too large — cannot copy as text", response.status, "too_large");
      }
    }
  }

  options?.signal?.throwIfAborted();
  const buffer = await response.arrayBuffer();
  if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
    throw new ApiError("File too large — cannot copy as text", response.status, "too_large");
  }
  // The body is read after its headers were adopted: a rebind meanwhile drops it too.
  await adoptResponse(fetched, null);
  return new Uint8Array(buffer);
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The error a non-ok response stands for. */
const failureOf = (status: number, payload: Record<string, unknown>, path?: string): Error => {
  const actualStatus = typeof status === "number" ? status : 500;
  if (actualStatus === 503 && payload.offline === true) {
    return new OfflineError(text(payload.error) ?? "You're offline");
  }
  if (actualStatus === 409 && payload.code === "snapshot-changed") {
    let requested: string | undefined;
    if (path) {
      const qIdx = path.indexOf("?");
      if (qIdx !== -1) {
        const params = new URLSearchParams(path.slice(qIdx + 1));
        requested = params.get("snapshot") ?? undefined;
      }
    }
    const current = text(payload.snapshotId);
    return new SnapshotChangedError(requested, current);
  }
  const committed = typeof payload.committed === "number" ? payload.committed : undefined;
  const epoch = typeof payload.epoch === "number" ? payload.epoch : undefined;
  const code = text(payload.code);
  const msg =
    code === "forbidden" ||
    code === "sso-required" ||
    code === "org-restricted" ||
    code === "not-found-or-inaccessible"
      ? (text(payload.message) ?? text(payload.error))
      : (text(payload.detail) ?? text(payload.error) ?? text(payload.message));
  return new ApiError(msg ?? "request failed", actualStatus, code, committed, epoch, payload);
};

/** A stream that ended, or broke, before its closing record: the server or the connection gave out. */
export class StreamEndedError extends Error {}

/**
 * The records of an NDJSON response, as they arrive. A non-ok response throws
 * as `api` does (it is JSON). The stream must close with a record of kind
 * `end`; one that stops before it throws `StreamEndedError`, since a
 * per-record consumer never sees the body end.
 */
export async function* apiNdjson<T extends { kind: string }>(
  path: string,
  signal: AbortSignal,
  retried = false,
): AsyncGenerator<T> {
  const fetched = await executeFetch(path, { signal }, undefined, { rethrowAbort: true });
  const { response } = fetched;
  const payload = await readFailurePayload(response);
  if (!retried && (await identityChanged(fetched, payload, path, false)) === "retry") {
    yield* apiNdjson<T>(path, signal, true);
    return;
  }
  if (!retried && (await bindingGone(fetched, payload)) === "retry") {
    yield* apiNdjson<T>(path, signal, true);
    return;
  }
  await adoptResponse(fetched, null, false);
  if (!response.ok) {
    if (payload === undefined) throw new ApiError("request failed", response.status);
    throw failureOf(response.status, payload, path);
  }
  if (!response.body) throw new StreamEndedError("the response had no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let ended = false;
  let drained = false;
  try {
    for (;;) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        signal.throwIfAborted();
        throw new StreamEndedError("the connection was lost", { cause: error });
      });
      if (done) {
        drained = true;
        break;
      }
      buffered += value;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim() !== "") {
          // Each record is the stream's answer as it arrives: one read under a binding that
          // has since ended is never yielded.
          if (fetched.pr !== null && fetched.pathKind !== "acting") {
            assertIncarnationCurrent(fetched.pr, fetched.responseIncarnation);
          }
          // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own wire format
          const record = JSON.parse(line) as T;
          if (record.kind === "end") ended = true;
          yield record;
        }
        newline = buffered.indexOf("\n");
      }
    }
  } finally {
    // A consumer that stopped early (a reducer threw, the query was
    // cancelled) leaves the body unread: cancel it so the request closes.
    if (!drained) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!ended) throw new StreamEndedError("the connection closed before the end");
}

/** A JSON-bodied request with an explicit method (POST, PATCH, DELETE…). */
export const send = <T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  binding?: WriteBinding,
): Promise<T> => api<T>(path, { method, body: JSON.stringify(body ?? {}) }, binding);

export const sendWithIncarnation = <T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponseWithIncarnation<T>> =>
  apiWithIncarnation<T>(path, { method, body: JSON.stringify(body ?? {}) });

export const post = <T = unknown>(
  path: string,
  body?: unknown,
  binding?: WriteBinding,
): Promise<T> => send<T>("POST", path, body, binding);
