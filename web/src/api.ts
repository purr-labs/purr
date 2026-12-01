import { recordRequest } from "./perfInstrumentation.ts";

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

export const isTransientError = (error: unknown): boolean =>
  error instanceof OfflineError ||
  error instanceof NetworkError ||
  (error instanceof ApiError && error.status >= 500);

export class DiscardedResponseError extends Error {
  constructor(message = "Response discarded: account revision mismatch") {
    super(message);
    this.name = "DiscardedResponseError";
  }
}

export type AdoptionKind = "boot" | "auth" | "authMutation" | "normal";

export type AdoptionResult =
  | { decision: "adopt"; revision: string }
  | { decision: "discard+resync"; message: string }
  | { decision: "discard"; message: string }
  | { decision: "pass" };

const EXACT_PATH_KINDS: Record<string, AdoptionKind> = {
  "/api/boot": "boot",
  "/api/auth": "auth",
  "/api/auth/token": "authMutation",
  "/api/auth/gh": "authMutation",
  "/api/auth/sign-out": "authMutation",
  "/api/auth/keychain-retry": "authMutation",
  "/api/auth/identities/activate": "authMutation",
  "/api/auth/identities/remove": "authMutation",
  "/api/auth/confirm": "authMutation",
};

export const pathKindOf = (path: string): AdoptionKind => {
  let pathname = path;
  try {
    pathname = new URL(path, "http://localhost").pathname;
  } catch {
    // keep path as is
  }
  return EXACT_PATH_KINDS[pathname] ?? "normal";
};

export const adoptionOf = (
  kind: AdoptionKind,
  requestRev: string | null,
  responseRev: string | null,
  payloadRev: string | null,
  currentRev: string | null,
): AdoptionResult => {
  if (kind === "boot") {
    if (responseRev !== null && payloadRev !== null && responseRev !== payloadRev) {
      return {
        decision: "discard+resync",
        message: "Response discarded: account revision mismatch between header and payload",
      };
    }
    const rev = responseRev ?? payloadRev;
    if (rev && currentRev === null) {
      return { decision: "adopt", revision: rev };
    }
    return { decision: "pass" };
  }

  if (kind === "auth" || kind === "authMutation") {
    if (requestRev !== currentRev) {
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
    const rev = responseRev ?? payloadRev;
    if (rev && rev !== currentRev) {
      return { decision: "adopt", revision: rev };
    }
    return { decision: "pass" };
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

let currentRevision: string | null = null;
let previousRevision: string | null = null;
let inFlightAuth: Promise<unknown> | null = null;

export const getAccountRevision = (): string | null => currentRevision;
export const getPreviousAccountRevision = (): string | null => previousRevision;

type RevisionListener = (rev: string) => void | Promise<void>;
const revisionListeners = new Set<RevisionListener>();
const revisionObservers = new Set<() => void>();

/** Subscribe React views to the current account identity. */
export const subscribeAccountRevision = (listener: () => void): (() => void) => {
  revisionObservers.add(listener);
  return () => revisionObservers.delete(listener);
};

export const onAccountRevisionChange = (listener: RevisionListener): (() => void) => {
  revisionListeners.add(listener);
  return () => {
    revisionListeners.delete(listener);
  };
};

export const setAccountRevision = async (rev: string | null): Promise<void> => {
  const previous = currentRevision;
  if (rev !== previous) previousRevision = previous;
  currentRevision = rev;
  if (previous !== null && rev !== previous) for (const listener of revisionObservers) listener();
  if (rev !== null && previous !== null && rev !== previous) {
    for (const listener of revisionListeners) {
      await listener(rev);
    }
  }
};

export const resetAccountRevisionForTests = (): void => {
  currentRevision = null;
  previousRevision = null;
  inFlightAuth = null;
};

const RESYNC_BACKOFF_MS = [500, 1000, 2000, 5000];

export const resyncAuth = async (): Promise<unknown> => {
  if (inFlightAuth) return inFlightAuth;
  inFlightAuth = (async () => {
    let attempt = 0;
    try {
      while (true) {
        try {
          const response = await fetch("/api/auth");
          const respRev = response.headers?.get?.("x-purr-account") ?? null;
          let payload: Record<string, unknown> | null = null;
          try {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            payload = (await response.json()) as Record<string, unknown>;
          } catch {}
          const rev = respRev ?? (typeof payload?.revision === "string" ? payload.revision : null);
          if (rev && rev !== currentRevision) {
            await setAccountRevision(rev);
          }
          return payload;
        } catch (err) {
          attempt++;
          if (attempt > 5) {
            throw err;
          }
          const delay = RESYNC_BACKOFF_MS[Math.min(attempt - 1, RESYNC_BACKOFF_MS.length - 1)]!;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    } finally {
      inFlightAuth = null;
    }
  })();
  return inFlightAuth;
};

/**
 * Asks the user to confirm the active identity's credential source (spec
 * §13) and resolves true once Keep has confirmed it on the server, false
 * for any other answer. Registered by the UI that can ask (the source
 * confirmation dialog); writes refused while none is registered fail with
 * the server's refusal.
 */
type UnconfirmedWriteHandler = () => Promise<boolean>;
let unconfirmedWriteHandler: UnconfirmedWriteHandler | null = null;

/** Registers who answers a write refused with 409 `account-unconfirmed`; returns the unregister. */
export const setUnconfirmedWriteHandler = (handler: UnconfirmedWriteHandler): (() => void) => {
  unconfirmedWriteHandler = handler;
  return () => {
    if (unconfirmedWriteHandler === handler) unconfirmedWriteHandler = null;
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface ExecutedFetch {
  response: Response;
  requestRevision: string | null;
  responseRevision: string | null;
  pathKind: AdoptionKind;
  isNonGet: boolean;
}

/**
 * `retryRevision` is the revision a retried write first went out under: the
 * retry carries THAT revision, never whatever is current when it dispatches,
 * so the server refuses it if the account changed in between.
 */
const executeFetch = async (
  path: string,
  options?: RequestInit,
  retryRevision?: string | null,
): Promise<ExecutedFetch> => {
  const method = (options?.method ?? "GET").toUpperCase();
  const isNonGet = method !== "GET" && method !== "HEAD";
  const pathKind = pathKindOf(path);

  // If auth resync is running and this is not boot/auth read, wait for it
  if (inFlightAuth !== null && pathKind !== "boot" && pathKind !== "auth") {
    await inFlightAuth;
  }

  const requestRevision = retryRevision !== undefined ? retryRevision : currentRevision;

  const headers: Record<string, string> = {};
  if (options?.headers) {
    if (options.headers instanceof Headers) {
      options.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(options.headers)) {
      for (const [k, v] of options.headers) headers[k] = v;
    } else {
      Object.assign(headers, options.headers);
    }
  }
  if (options?.body && !headers["content-type"] && !headers["Content-Type"]) {
    headers["content-type"] = "application/json";
  }
  if (isNonGet && requestRevision !== null) {
    headers["X-Purr-Account"] = requestRevision;
  }

  let response: Response;
  try {
    if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
      recordRequest(options?.method ?? "GET", path);
    }
    response = await fetch(path, {
      ...options,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    });
  } catch (cause) {
    throw new NetworkError("purr is not responding", { cause });
  }

  const responseRevision = response.headers?.get?.("x-purr-account") ?? null;
  return { response, requestRevision, responseRevision, pathKind, isNonGet };
};

export const api = <T = unknown>(path: string, options?: RequestInit): Promise<T> =>
  request<T>(path, options);

/** `api`, where `retryRevision` marks the one retry after a source confirmation. */
const request = async <T>(
  path: string,
  options: RequestInit | undefined,
  retryRevision?: string | null,
): Promise<T> => {
  const { response, requestRevision, responseRevision, pathKind, isNonGet } = await executeFetch(
    path,
    options,
    retryRevision,
  );

  // A 204 carries nothing to parse — an acknowledgement, say.
  const rawPayload: unknown = response.status === 204 ? undefined : await response.json();
  const payload = isRecord(rawPayload) ? rawPayload : undefined;
  options?.signal?.throwIfAborted();

  const payloadRev = typeof payload?.revision === "string" ? payload.revision : null;
  const adoption = adoptionOf(
    pathKind,
    requestRevision,
    responseRevision,
    payloadRev,
    currentRevision,
  );

  if (adoption.decision === "adopt") {
    await setAccountRevision(adoption.revision);
  } else if (adoption.decision === "discard+resync") {
    await resyncAuth();
    throw new DiscardedResponseError(adoption.message);
  } else if (adoption.decision === "discard") {
    throw new DiscardedResponseError(adoption.message);
  }

  if (!response.ok) {
    if (payload === undefined) throw new ApiError("request failed", response.status);
    if (
      response.status === 409 &&
      payload.code === "account-unconfirmed" &&
      isNonGet &&
      pathKind === "normal" &&
      retryRevision === undefined &&
      unconfirmedWriteHandler !== null
    ) {
      return retryAfterConfirmation<T>(unconfirmedWriteHandler, path, options, requestRevision);
    }
    throw failureOf(response.status, payload, path);
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return rawPayload as T;
};

/**
 * A write the server refused because the active identity's source is not
 * confirmed yet (spec §13): asks once (the dialog every concurrent write
 * shares), then retries the same request once, under its ORIGINAL revision.
 * A write is never retried for another account (AGENTS.md §6.1): a write
 * from an account that is no longer current is discarded without asking,
 * and any answer but Keep, or an account change while asking, discards it.
 */
const retryAfterConfirmation = async <T>(
  ask: UnconfirmedWriteHandler,
  path: string,
  options: RequestInit | undefined,
  requestRevision: string | null,
): Promise<T> => {
  if (getAccountRevision() !== requestRevision) {
    throw new DiscardedResponseError("Write discarded: account changed while it was in flight");
  }
  const confirmed = await ask();
  if (!confirmed) {
    throw new DiscardedResponseError("Write discarded: the GitHub account was not confirmed");
  }
  if (getAccountRevision() !== requestRevision) {
    throw new DiscardedResponseError("Write discarded: account changed before it was confirmed");
  }
  return request<T>(path, options, requestRevision);
};

export const apiBytes = async (
  path: string,
  options?: RequestInit,
  maxBytes?: number,
): Promise<Uint8Array> => {
  const { response, requestRevision, responseRevision, pathKind } = await executeFetch(
    path,
    options,
  );

  const adoption = adoptionOf(pathKind, requestRevision, responseRevision, null, currentRevision);

  if (adoption.decision === "adopt") {
    await setAccountRevision(adoption.revision);
  } else if (adoption.decision === "discard+resync") {
    await resyncAuth();
    throw new DiscardedResponseError(adoption.message);
  } else if (adoption.decision === "discard") {
    throw new DiscardedResponseError(adoption.message);
  }

  if (!response.ok) {
    let payload: Record<string, unknown> | undefined;
    try {
      const rawPayload: unknown = await response.json();
      payload = isRecord(rawPayload) ? rawPayload : undefined;
    } catch {}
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

/** A stream that ended before its closing record: the server or the connection gave out. */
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
): AsyncGenerator<T> {
  const pathKind = pathKindOf(path);
  if (inFlightAuth !== null && pathKind !== "boot" && pathKind !== "auth") {
    await inFlightAuth;
  }
  const requestRevision = currentRevision;
  let response: Response;
  try {
    if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
      recordRequest("GET", path);
    }
    response = await fetch(path, { signal });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new NetworkError("purr is not responding", { cause });
  }
  const responseRevision = response.headers?.get?.("x-purr-account") ?? null;
  const adoption = adoptionOf(pathKind, requestRevision, responseRevision, null, currentRevision);
  if (adoption.decision === "adopt") {
    await setAccountRevision(adoption.revision);
  } else if (adoption.decision === "discard+resync") {
    void resyncAuth();
    throw new DiscardedResponseError(adoption.message);
  } else if (adoption.decision === "discard") {
    throw new DiscardedResponseError(adoption.message);
  }
  if (!response.ok) throw failureOf(response.status, await response.json(), path);
  if (!response.body) throw new StreamEndedError("the response had no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let ended = false;
  let drained = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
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
  if (!ended) throw new StreamEndedError("the history stopped before it finished");
}

/** A JSON-bodied request with an explicit method (POST, PATCH, DELETE…). */
export const send = <T = unknown>(method: string, path: string, body?: unknown): Promise<T> =>
  api<T>(path, { method, body: JSON.stringify(body ?? {}) });

export const post = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  send<T>("POST", path, body);
