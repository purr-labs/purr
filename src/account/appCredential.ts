import { GITHUB_ACCESS_TOKEN_URL, PURR_OAUTH_CLIENT_ID } from "@purr/constants";
import { trimTrailingSlashes } from "@purr/github-refs";
import { type HostProfile } from "./hostProfile.ts";
import { SecretStoreError, type SecretStore } from "./secrets.ts";
import { TOKEN_ENDPOINT_TIMEOUT_MS } from "./oauthApp.ts";
import { GitHubNetworkError } from "../githubErrors.ts";

export const REFRESH_EARLY_MS = 300_000;
export const RETRY_MS = 30_000;
export const SAVE_RETRY_MS = 60_000;
export const UNSAVED_ROTATION_WARNING =
  "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.";
export const UNSAVED_REFUSED_AGAIN_WARNING =
  "The keychain refused again, so purr still couldn't save your GitHub sign-in. It works until purr quits. Choose Try again to save it.";

export interface AppCredential {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  clientId?: string;
}

const REFRESH_ERROR_MESSAGES: Record<string, string> = {
  bad_refresh_token: "The refresh token is invalid or expired.",
  invalid_request: "The refresh request was malformed.",
  unauthorized_client: "The OAuth client is not authorized.",
  unsupported_grant_type: "The refresh grant type is not supported.",
  invalid_client: "The OAuth client credentials are invalid.",
  incorrect_client_credentials: "The refresh token is invalid or expired.",
};

export function sanitizeRefreshError(errorCode: unknown): string {
  if (typeof errorCode === "string" && Object.hasOwn(REFRESH_ERROR_MESSAGES, errorCode)) {
    return REFRESH_ERROR_MESSAGES[errorCode] ?? "OAuth token refresh failed";
  }
  return "OAuth token refresh failed";
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isErrorResponse(val: unknown): val is { error: string } {
  return isRecord(val) && typeof val.error === "string";
}

function isRefreshResponse(val: unknown): val is {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
} {
  return (
    isRecord(val) && typeof val.access_token === "string" && typeof val.refresh_token === "string"
  );
}

export function parseStoredCredential(raw: string): AppCredential {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.accessToken === "string") {
      const refreshToken =
        typeof parsed.refreshToken === "string" ? parsed.refreshToken : undefined;
      const expiresAt =
        typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : undefined;
      const refreshTokenExpiresAt =
        typeof parsed.refreshTokenExpiresAt === "number" &&
        Number.isFinite(parsed.refreshTokenExpiresAt)
          ? parsed.refreshTokenExpiresAt
          : undefined;
      const clientId = typeof parsed.clientId === "string" ? parsed.clientId : undefined;
      return {
        accessToken: parsed.accessToken,
        ...(refreshToken !== undefined ? { refreshToken } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
      };
    }
  } catch {
    // not JSON
  }
  return { accessToken: raw };
}

export function serializeCredential(cred: AppCredential): string {
  if (!cred.refreshToken) {
    return cred.accessToken;
  }
  return JSON.stringify({
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken,
    ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
    ...(cred.refreshTokenExpiresAt !== undefined
      ? { refreshTokenExpiresAt: cred.refreshTokenExpiresAt }
      : {}),
    ...(cred.clientId !== undefined ? { clientId: cred.clientId } : {}),
  });
}

export function getAccessTokenUrl(profile: HostProfile): string {
  if (profile.host === "github.com") {
    return GITHUB_ACCESS_TOKEN_URL;
  }
  const tokenPath = new URL(GITHUB_ACCESS_TOKEN_URL).pathname;
  return `${trimTrailingSlashes(profile.web)}${tokenPath}`;
}

export function validateRefreshDestination(targetUrl: string, profile: HostProfile): URL {
  const expectedUrlStr = getAccessTokenUrl(profile);
  const expected = new URL(expectedUrlStr);
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid refresh destination URL: ${targetUrl}`);
  }
  if (
    target.protocol !== expected.protocol ||
    target.hostname !== expected.hostname ||
    target.port !== expected.port ||
    target.pathname !== expected.pathname ||
    target.search !== "" ||
    target.hash !== "" ||
    target.username !== "" ||
    target.password !== ""
  ) {
    throw new Error(`Refusing refresh: destination URL mismatch: ${targetUrl}`);
  }
  return expected;
}

export class CredentialNeedsSignIn extends Error {
  readonly reason: "expired" | "refused" | "elsewhere";

  constructor(
    reason: "expired" | "refused" | "elsewhere" = "refused",
    message = "App credential needs sign-in",
  ) {
    super(message);
    this.name = "CredentialNeedsSignIn";
    this.reason = reason;
  }
}

export class RefreshTransientError extends GitHubNetworkError {
  constructor(message = "OAuth token refresh failed", options?: ErrorOptions) {
    super(message, options);
    this.name = "RefreshTransientError";
  }
}

export function signInCopy(reason: "expired" | "refused"): string {
  return reason === "expired"
    ? "Your GitHub sign-in expired. Sign in again."
    : "purr's GitHub sign-in stopped working. Sign in again.";
}

export type RefreshOutcome = "refreshed" | "adopted";

export function createAppCredential(options: {
  key: string;
  initial: AppCredential;
  store: SecretStore;
  profile: HostProfile;
  now: () => number;
  fetch: typeof fetch;
  clientId?: string;
  timeoutMs?: number;
  retryMs?: number;
  saveRetryMs?: number;
  isSignedOut?: () => boolean;
}) {
  let pair: AppCredential | null = options.initial;
  let baseline: string | null = options.initial.refreshToken ?? null;
  let isUnsaved = false;
  let lastSaveAttemptAt = 0;
  let lastRefreshFailure: { error: unknown; at: number } | null = null;
  let flight: Promise<RefreshOutcome> | null = null;
  let saveFlight: Promise<void> | null = null;
  /** The attempt in flight is a Try again (made after `allowAgain`), so another may join it. */
  let saveFlightForced = false;
  const retryMs = options.retryMs ?? RETRY_MS;
  const saveRetryMs = options.saveRetryMs ?? SAVE_RETRY_MS;

  /** The pair this credential held before the current one, for `tokenExpired`. */
  let superseded: AppCredential | null = null;

  function replacePair(next: AppCredential): void {
    if (pair && pair.accessToken !== next.accessToken) superseded = pair;
    pair = next;
  }

  function current(): string {
    if (!pair) throw new CredentialNeedsSignIn();
    return pair.accessToken;
  }
  function canRefresh(): boolean {
    return Boolean(pair?.refreshToken);
  }
  function unsaved(): boolean {
    return isUnsaved;
  }
  function expiresSoon(): boolean {
    return Boolean(
      pair?.refreshToken &&
      pair.expiresAt !== undefined &&
      options.now() >= pair.expiresAt - REFRESH_EARLY_MS,
    );
  }
  function expired(): boolean {
    return Boolean(
      pair?.refreshToken && pair.expiresAt !== undefined && options.now() >= pair.expiresAt,
    );
  }
  /**
   * Whether `token`, a token this credential handed out, is past its expiry. A token older
   * than the previous pair predates two refreshes and counts as expired.
   */
  function tokenExpired(token: string): boolean {
    const held =
      pair?.accessToken === token ? pair : superseded?.accessToken === token ? superseded : null;
    if (!held) return true;
    return held.expiresAt !== undefined && options.now() >= held.expiresAt;
  }
  /**
   * How a refresh ended: `refreshed` when GitHub answered this credential's own refresh of the
   * pair it held, `adopted` when the pair now held came from storage (another process wrote
   * it, and the pair's owner is not known from this credential alone).
   */
  async function refreshPair(): Promise<RefreshOutcome> {
    return await options.store.exclusive(async (): Promise<RefreshOutcome> => {
      // Set once a stored pair replaced the held one: a refresh of it is not of our own pair.
      let fromStore = false;
      if (!pair || !pair.refreshToken) throw new CredentialNeedsSignIn();

      let rawStored: string | null = null;
      let storeRead = true;
      try {
        rawStored = await options.store.get(options.key);
      } catch (err) {
        // An unsaved pair exists only in memory. When the keychain won't open,
        // refresh from memory rather than lose it; the save afterwards fails
        // the same way, so the pair stays unsaved and Try again stays offered.
        if (!isUnsaved || !(err instanceof SecretStoreError)) throw err;
        storeRead = false;
      }
      const stored = rawStored !== null ? parseStoredCredential(rawStored) : null;

      if (stored === null && options.isSignedOut?.()) {
        pair = null;
        isUnsaved = false;
        throw new CredentialNeedsSignIn("elsewhere");
      }
      if (!storeRead) {
        // Nothing to compare with or save: go straight to the refresh.
      } else if (stored === null) {
        try {
          await options.store.set(options.key, serializeCredential(pair));
          baseline = pair.refreshToken ?? null;
          isUnsaved = false;
        } catch {
          isUnsaved = true;
          lastSaveAttemptAt = options.now();
        }
      } else if (stored.refreshToken !== baseline) {
        replacePair(stored);
        baseline = stored.refreshToken ?? null;
        isUnsaved = false;
        fromStore = true;
        if (!expiresSoon()) {
          return "adopted";
        }
      } else if (isUnsaved) {
        try {
          await options.store.set(options.key, serializeCredential(pair));
          baseline = pair.refreshToken ?? null;
          isUnsaved = false;
        } catch {
          lastSaveAttemptAt = options.now();
        }
      }

      const old = pair;
      if (!old?.refreshToken) throw new CredentialNeedsSignIn();
      const clientId = old.clientId ?? options.clientId ?? PURR_OAUTH_CLIENT_ID;
      if (!clientId.trim()) throw new Error("OAuth app client_id is not configured for refresh");
      const url = getAccessTokenUrl(options.profile);
      validateRefreshDestination(url, options.profile);
      const timeoutMs = options.timeoutMs ?? TOKEN_ENDPOINT_TIMEOUT_MS;
      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await options.fetch(url, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: clientId,
            grant_type: "refresh_token",
            refresh_token: old.refreshToken,
          }).toString(),
          redirect: "manual",
          signal,
        });
      } catch (err) {
        throw new RefreshTransientError("OAuth token refresh failed", { cause: err });
      }
      if (signal.aborted) {
        throw new RefreshTransientError("OAuth token refresh failed", { cause: signal.reason });
      }
      if (res.status >= 300 && res.status < 400)
        throw new Error("Unexpected redirect from access token endpoint");
      if (res.status >= 500 || res.status === 429) {
        throw new RefreshTransientError("OAuth token refresh failed");
      }
      let json: unknown;
      try {
        json = await res.json();
      } catch (err) {
        throw new RefreshTransientError("OAuth token refresh failed", { cause: err });
      }
      if (signal.aborted) {
        throw new RefreshTransientError("OAuth token refresh failed", { cause: signal.reason });
      }
      if (isErrorResponse(json)) {
        const currentRaw = storeRead ? await options.store.get(options.key) : null;
        const currentStored = currentRaw !== null ? parseStoredCredential(currentRaw) : null;
        if (
          currentStored !== null &&
          currentStored.refreshToken !== old.refreshToken &&
          currentStored.refreshToken !== baseline
        ) {
          replacePair(currentStored);
          baseline = currentStored.refreshToken ?? null;
          isUnsaved = false;
          return "adopted";
        }
        pair = null;
        isUnsaved = false;
        if (
          currentStored !== null &&
          (currentStored.refreshToken === old.refreshToken ||
            currentStored.refreshToken === baseline)
        ) {
          try {
            await options.store.delete(options.key);
          } catch {
            // best effort deletion
          }
        }
        throw new CredentialNeedsSignIn(
          // GitHub answers a used-up or unknown refresh token with
          // incorrect_client_credentials; a wrong client ID is a 404.
          json.error === "bad_refresh_token" || json.error === "incorrect_client_credentials"
            ? "expired"
            : "refused",
          sanitizeRefreshError(json.error),
        );
      }
      if (!res.ok) throw new RefreshTransientError("OAuth token refresh failed");
      if (!isRefreshResponse(json)) {
        throw new RefreshTransientError("OAuth token refresh failed");
      }
      const expiresIn =
        typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
          ? json.expires_in
          : 28800;
      const refreshExpiresIn =
        typeof json.refresh_token_expires_in === "number" &&
        Number.isFinite(json.refresh_token_expires_in)
          ? json.refresh_token_expires_in
          : undefined;
      const next: AppCredential = {
        accessToken: json.access_token,
        refreshToken: json.refresh_token,
        expiresAt: options.now() + expiresIn * 1000,
        ...(refreshExpiresIn !== undefined
          ? { refreshTokenExpiresAt: options.now() + refreshExpiresIn * 1000 }
          : {}),
        clientId,
      };
      // Set pair = next before writing; a write failure keeps next in memory as unsaved.
      replacePair(next);
      try {
        await options.store.set(options.key, serializeCredential(next));
        baseline = next.refreshToken ?? null;
        isUnsaved = false;
      } catch {
        isUnsaved = true;
        lastSaveAttemptAt = options.now();
      }
      return fromStore ? "adopted" : "refreshed";
    });
  }
  /**
   * Saves an unsaved pair again, at most every `saveRetryMs`. `force` is Try again: it clears
   * the store's refusal latch right before its own attempt, and never joins a background
   * attempt that began before it (one that read under the refusal it retries).
   */
  async function retrySave(opts?: { force?: boolean }): Promise<void> {
    const force = opts?.force === true;
    if (!isUnsaved || !pair) return;
    if (!force && options.now() - lastSaveAttemptAt < saveRetryMs) return;
    if (saveFlight) {
      if (!force || saveFlightForced) return saveFlight;
      // Wait the background attempt out, then make Try again's own.
      await saveFlight;
      return retrySave(opts);
    }
    saveFlightForced = force;
    saveFlight = options.store
      .exclusive(async () => {
        if (!isUnsaved || !pair) return;
        if (!force && options.now() - lastSaveAttemptAt < saveRetryMs) return;
        // A Try again clears the refusal latch itself, holding the lock, right before its own
        // keychain access: an attempt that never gets this far leaves the refusal latched.
        if (force) options.store.allowAgain();
        let rawStored: string | null = null;
        try {
          rawStored = await options.store.get(options.key);
        } catch {
          rawStored = null;
        }
        const stored = rawStored !== null ? parseStoredCredential(rawStored) : null;
        if (stored !== null && stored.refreshToken !== baseline) {
          replacePair(stored);
          baseline = stored.refreshToken ?? null;
          isUnsaved = false;
          return;
        }
        lastSaveAttemptAt = options.now();
        try {
          await options.store.set(options.key, serializeCredential(pair));
          baseline = pair.refreshToken ?? null;
          isUnsaved = false;
        } catch {
          // Remain unsaved; next attempt after saveRetryMs.
        }
      })
      .catch(() => {
        lastSaveAttemptAt = options.now();
      })
      .finally(() => {
        saveFlight = null;
      });
    return saveFlight;
  }
  function refresh(): Promise<RefreshOutcome> {
    if (lastRefreshFailure !== null && options.now() - lastRefreshFailure.at < retryMs) {
      return Promise.reject(lastRefreshFailure.error);
    }
    if (!flight)
      flight = refreshPair()
        .then((outcome) => {
          lastRefreshFailure = null;
          return outcome;
        })
        .catch((err: unknown) => {
          if (err instanceof CredentialNeedsSignIn) {
            lastRefreshFailure = null;
          } else {
            lastRefreshFailure = { error: err, at: options.now() };
          }
          throw err;
        })
        .finally(() => {
          flight = null;
        });
    return flight;
  }
  return {
    current,
    canRefresh,
    expiresSoon,
    expired,
    tokenExpired,
    refresh,
    unsaved,
    retrySave,
  };
}
