// GitHub-connectivity tracking. purr's server runs locally, so "offline"
// means one thing only: network calls to GitHub are failing. Every GitHub
// exec boundary (src/github.ts) reports its outcome here; failures are
// classified as network-unreachable (offline) vs normal API errors (4xx,
// GraphQL validation — still online), and the singleton below keeps the
// current verdict plus when it last flipped. Any successful GitHub call marks
// the server online again.

import { GitHubNetworkError } from "./githubErrors.ts";

export type GitHubFailureKind = "network" | "api";

/**
 * Classifies a failed GitHub call: `network` when the error is a GitHubNetworkError,
 * `api` otherwise (GitHub answered with an error).
 */
export const classifyGitHubError = (error: unknown): GitHubFailureKind => {
  if (
    error instanceof GitHubNetworkError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: string }).name === "GitHubNetworkError")
  ) {
    return "network";
  }
  return "api";
};

export const isNetworkError = (error: unknown): boolean => classifyGitHubError(error) === "network";

/** A connection as its server's entry shows it: the current verdict and when it flipped. */
export interface ConnectivitySnapshot {
  online: boolean;
  /** ISO timestamp of the last offline↔online transition (server start when none yet). */
  since: string;
}

export type TransitionListener = (online: boolean) => void;

export interface Connectivity {
  isOnline: () => boolean;
  reportGitHubSuccess: () => void;
  reportGitHubFailure: (error: unknown) => GitHubFailureKind;
  snapshot: () => ConnectivitySnapshot;
  onTransition: (listener: TransitionListener) => () => void;
  subscribe: (listener: TransitionListener) => () => void;
  resetForTests: () => void;
}

export const createConnectivity = (): Connectivity => {
  let online = true;
  let since = new Date().toISOString();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: connectivity status and listeners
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

  const reportGitHubSuccess = (): void => {
    transitionTo(true);
  };

  const reportGitHubFailure = (error: unknown): GitHubFailureKind => {
    const kind = classifyGitHubError(error);
    if (kind === "network") transitionTo(false);
    return kind;
  };

  return {
    isOnline: (): boolean => online,
    reportGitHubSuccess,
    reportGitHubFailure,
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

/** Reported by every successful GitHub call — flips offline→online (and notifies). */
export const reportGitHubSuccess = (): void => defaultConnectivity.reportGitHubSuccess();

/**
 * Reported by every failed GitHub call. Only a network-classified failure flips
 * online→offline; API errors are proof GitHub answered. Returns the
 * classification so callers can branch on it without re-classifying.
 */
export const reportGitHubFailure = (error: unknown): GitHubFailureKind =>
  defaultConnectivity.reportGitHubFailure(error);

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
