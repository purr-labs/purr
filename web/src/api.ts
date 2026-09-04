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

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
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
  const payload = await response.json();
  if (!response.ok) {
    if (response.status === 503 && payload.offline === true) {
      throw new OfflineError(payload.error || "You're offline");
    }
    throw new ApiError(
      payload.detail || payload.error || "request failed",
      response.status,
      typeof payload.code === "string" ? payload.code : undefined,
    );
  }
  return payload;
};

/** A JSON-bodied request with an explicit method (POST, PATCH, DELETE…). */
export const send = <T = unknown>(method: string, path: string, body?: unknown): Promise<T> =>
  api<T>(path, { method, body: JSON.stringify(body ?? {}) });

export const post = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  send<T>("POST", path, body);
