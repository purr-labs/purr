// GitHub-connectivity tracking. purr's server runs locally, so "offline"
// means one thing only: `gh`'s network calls to GitHub are failing. Every gh
// exec boundary (src/github.ts) reports its outcome here; failures are
// classified as network-unreachable (offline) vs normal API errors (4xx,
// GraphQL validation — still online), and the singleton below keeps the
// current verdict plus when it last flipped. Any successful gh call marks the
// server online again — in practice the refresh-indicator poller's 60s
// `gh pr view` doubles as the reconnect probe.
// `isNetworkErrorText` also reads git's fetch errors (src/git.ts `fetchOid`);
// those do not report to the verdict below.

/** What a failed gh call says about connectivity. */
export type GhFailureKind = "network" | "api";

/**
 * Stderr/message shapes of a call that could not REACH GitHub, collected
 * from real `gh` runs against a dead network (unreachable proxy, bogus host)
 * plus Go's stdlib net error vocabulary, which gh surfaces verbatim:
 *
 *   Post "https://api.github.com/graphql": proxyconnect tcp: dial tcp
 *     127.0.0.1:1: connect: connection refused         (unreachable proxy)
 *   error connecting to api.github.com
 *   check your internet connection or https://githubstatus.com
 *                                                       (gh's own offline text)
 *   dial tcp: lookup api.github.com: no such host       (DNS down)
 *
 * and from `git fetch` over https, which prints curl's text:
 *
 *   fatal: unable to access 'https://github.com/o/r.git/': Failed to connect
 *     to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server
 *   fatal: unable to access '…': Could not resolve host: github.com
 *   fatal: unable to access '…': Could not resolve proxy: proxy.example
 *
 * "unable to access" alone is not one: git prints it for an HTTP 403 too.
 * Anything else — HTTP 4xx/5xx bodies, "GraphQL: Could not resolve…",
 * "gh: Not Found (HTTP 404)", "not our ref" — means GitHub answered: an API
 * error, online.
 */
const NETWORK_ERROR_PATTERNS = [
  "error connecting to",
  "check your internet connection",
  "could not resolve host",
  "no such host",
  "connection refused",
  "connection reset",
  "connection timed out",
  "network is unreachable",
  "proxyconnect",
  "dial tcp",
  "tls handshake timeout",
  "i/o timeout",
  "context deadline exceeded",
  "temporary failure in name resolution",
  "failed to connect to",
  "couldn't connect to server",
  "could not resolve proxy",
  "resolving timed out",
  "operation timed out",
];

/** `execFile` failures carry `stderr` as a string or Buffer; other shapes aren't stringified. */
export const stderrOf = (error: unknown): string => {
  if (typeof error !== "object" || error === null || !("stderr" in error)) return "";
  const { stderr } = error;
  if (typeof stderr === "string") return stderr;
  if (stderr instanceof Buffer) return stderr.toString();
  return "";
};

/** Whether a failure's text reads as could-not-reach-GitHub (the shapes above). */
export const isNetworkErrorText = (text: string): boolean => {
  const lower = text.toLowerCase();
  return NETWORK_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
};

/**
 * Classifies a failed gh call: `network` when the failure text matches a
 * can't-reach-GitHub shape, `api` otherwise (GitHub answered with an error —
 * or the failure is local, e.g. gh missing from PATH, which is not an
 * offline condition either).
 */
export const classifyGhError = (error: unknown): GhFailureKind =>
  isNetworkErrorText([stderrOf(error), error instanceof Error ? error.message : ""].join("\n"))
    ? "network"
    : "api";

export const isNetworkError = (error: unknown): boolean => classifyGhError(error) === "network";

/** The GET /api/connectivity core: the current verdict and when it flipped. */
export interface ConnectivitySnapshot {
  online: boolean;
  /** ISO timestamp of the last offline↔online transition (server start when none yet). */
  since: string;
}

export type TransitionListener = (online: boolean) => void;

export interface Connectivity {
  isOnline: () => boolean;
  reportGhSuccess: () => void;
  reportGhFailure: (error: unknown) => GhFailureKind;
  snapshot: () => ConnectivitySnapshot;
  onTransition: (listener: TransitionListener) => () => void;
  subscribe: (listener: TransitionListener) => () => void;
  resetForTests: () => void;
}

export const createConnectivity = (): Connectivity => {
  let online = true;
  let since = new Date().toISOString();
  const listeners = new Set<TransitionListener>();

  const transitionTo = (next: boolean): void => {
    if (online === next) return;
    online = next;
    since = new Date().toISOString();
    for (const listener of listeners) listener(next);
  };

  const onTransition = (listener: TransitionListener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  return {
    isOnline: (): boolean => online,
    reportGhSuccess: (): void => {
      transitionTo(true);
    },
    reportGhFailure: (error: unknown): GhFailureKind => {
      const kind = classifyGhError(error);
      if (kind === "network") transitionTo(false);
      return kind;
    },
    snapshot: (): ConnectivitySnapshot => ({ online, since }),
    onTransition,
    subscribe: onTransition,
    resetForTests: (): void => {
      online = true;
      since = new Date().toISOString();
      listeners.clear();
    },
  };
};

export const defaultConnectivity = createConnectivity();

/** Reported by every successful gh call — flips offline→online (and notifies). */
export const reportGhSuccess = (): void => defaultConnectivity.reportGhSuccess();

/**
 * Reported by every failed gh call. Only a network-classified failure flips
 * online→offline; API errors are proof GitHub answered. Returns the
 * classification so callers can branch on it without re-classifying.
 */
export const reportGhFailure = (error: unknown): GhFailureKind =>
  defaultConnectivity.reportGhFailure(error);

export const isOnline = (): boolean => defaultConnectivity.isOnline();

export const snapshot = (): ConnectivitySnapshot => defaultConnectivity.snapshot();

/**
 * Subscribes to offline↔online transitions (called with the NEW state);
 * returns the unsubscribe. The server uses the offline→online edge to replay
 * the comment outbox exactly once per reconnect.
 */
export const onTransition = (listener: TransitionListener): (() => void) =>
  defaultConnectivity.onTransition(listener);

export const subscribe = (listener: TransitionListener): (() => void) =>
  defaultConnectivity.subscribe(listener);

/** Test-only: back to a fresh online state with no listeners. */
export const resetForTests = (): void => defaultConnectivity.resetForTests();
