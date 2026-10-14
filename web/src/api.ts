/**
 * The server's "GitHub is unreachable" rejection (HTTP 503 with an `offline`
 * marker) — distinguished so mutation failure toasts can say "you're
 * offline" consistently instead of echoing raw error text.
 */
export class OfflineError extends Error {}

export const isOfflineError = (error: unknown): error is OfflineError =>
  error instanceof OfflineError;

/**
 * The local purr server itself did not answer — it is restarting, or the browser
 * has no network at all. Distinguished from every other failure because it says
 * NOTHING about the request: a bare `fetch` rejection is indistinguishable from
 * a real "this PR cannot be opened" once it has been flattened into a generic
 * Error, and callers that react by discarding state need to tell them apart.
 */
export class NetworkError extends Error {}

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

export const api = async <T = unknown>(path: string, options?: RequestInit): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(path, {
      ...options,
      headers: options?.body ? { "content-type": "application/json" } : undefined,
    });
  } catch (cause) {
    throw new NetworkError("purr is not responding", { cause });
  }
  // A 204 carries nothing to parse — an acknowledgement, say.
  const payload = response.status === 204 ? undefined : await response.json();
  if (!response.ok) {
    if (payload === undefined) throw new ApiError("request failed", response.status);
    throw failureOf(response.status, payload);
  }
  return payload;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The error a non-ok response stands for. */
const failureOf = (status: number, payload: Record<string, unknown>): Error => {
  const actualStatus = typeof status === "number" ? status : 500;
  if (actualStatus === 503 && payload.offline === true) {
    return new OfflineError(text(payload.error) ?? "You're offline");
  }
  const committed = typeof payload.committed === "number" ? payload.committed : undefined;
  const epoch = typeof payload.epoch === "number" ? payload.epoch : undefined;
  return new ApiError(
    text(payload.detail) ?? text(payload.error) ?? "request failed",
    actualStatus,
    text(payload.code),
    committed,
    epoch,
    payload,
  );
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
  let response: Response;
  try {
    response = await fetch(path, { signal });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new NetworkError("purr is not responding", { cause });
  }
  if (!response.ok) throw failureOf(response.status, await response.json());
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
