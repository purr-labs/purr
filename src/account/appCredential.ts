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

/** The settings can't be read, so a refresh can't tell whether the user is still signed in. */
export class SettingsUnreadableError extends Error {
  constructor(message = "purr can't read its settings right now. Try again.") {
    super(message);
    this.name = "SettingsUnreadableError";
  }
}

/**
 * The stored sign-in a credential was built from, as the settings on disk have it now: the
 * `same` one, `replaced` by another sign-in or source, or `gone`; `unknown` when they can't
 * be read.
 */
export type EntryNow = "same" | "replaced" | "gone" | "unknown";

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
  /** Reads the settings from disk; never throws. */
  entryNow: () => EntryNow;
  /**
   * When the sign-in was stored. Once such a sign-in is replaced or gone it doesn't come back;
   * one stored before this was recorded (undefined) can't be told from the next.
   */
  credentialAt: string | undefined;
}) {
  let pair: AppCredential | null = options.initial;
  /** Why there is no `pair` any more. */
  let endedBy: CredentialNeedsSignIn | null = null;
  /** The pair GitHub refused is out of the vault. */
  let refusedDeleted = false;
  /** The refresh token last known to be in the vault; not `pair`'s when a save failed. */
  let baseline: string | null = options.initial.refreshToken ?? null;
  /**
   * The refresh tokens sent to GitHub since the vault last held `pair`: used up once GitHub
   * answered with a new pair, so one of them in the vault is older than what is in memory.
   */
  let sentTokens: string[] = [];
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
    if (!pair) throw endedBy ?? new CredentialNeedsSignIn();
    return pair.accessToken;
  }
  /** Why this credential has no pair left; null while it has one. It never gets another. */
  function ended(): CredentialNeedsSignIn | null {
    return endedBy;
  }
  function refreshing(): boolean {
    return flight !== null;
  }
  function canRefresh(): boolean {
    return Boolean(pair?.refreshToken);
  }
  function unsaved(): boolean {
    return isUnsaved;
  }
  /**
   * This object has, or a refresh under way may give it, a pair that is nowhere else: dropping
   * it could cost the user their sign-in. True from the start of a refresh, however it was
   * started, until the pair is saved.
   */
  function mayHoldOnlyCopy(): boolean {
    return isUnsaved || flight !== null;
  }
  /**
   * The vault may have a pair for this sign-in that only this object knows is used up: a newer
   * one is held here, or this one ended after sending it, and it was not deleted. No matter once
   * the sign-in itself is over.
   */
  function outdatesVault(): boolean {
    if (mayHoldOnlyCopy()) return true;
    if (endedBy === null || sentTokens.length === 0 || refusedDeleted) return false;
    return !(options.credentialAt !== undefined && endedElsewhere(options.entryNow()));
  }
  /** Why `stored`, read from the vault, serves nobody: this credential sent it, and ended. */
  function endOf(stored: AppCredential): CredentialNeedsSignIn | null {
    const token = stored.refreshToken;
    return token !== undefined && sentTokens.includes(token) ? endedBy : null;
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
  /** Holds the pair the vault has, in place of this credential's own. */
  function adopt(stored: AppCredential): void {
    replacePair(stored);
    vaultHolds(stored);
  }

  /** `held`, the current pair, is what the vault has. */
  function vaultHolds(held: AppCredential): void {
    baseline = held.refreshToken ?? null;
    sentTokens = [];
    isUnsaved = false;
  }

  /** Holds `stored`, read from the vault just now, if someone else put it there. */
  function follow(stored: AppCredential): void {
    if (isNewer(stored)) adopt(stored);
  }

  /** Someone else put the vault's pair there: it is neither the one known there nor one sent. */
  function isNewer(stored: AppCredential): boolean {
    const token = stored.refreshToken;
    return token !== baseline && (token === undefined || !sentTokens.includes(token));
  }

  /** Makes `next` the pair and saves it. A save that fails leaves it unsaved, and rejects. */
  async function save(next: AppCredential): Promise<void> {
    replacePair(next);
    try {
      await options.store.set(options.key, serializeCredential(next));
    } catch (err) {
      keepUnsaved(next);
      throw err;
    }
    vaultHolds(next);
  }

  /** Holds `next` in memory only, for `retrySave` to save. */
  function keepUnsaved(next: AppCredential): void {
    replacePair(next);
    isUnsaved = true;
    lastSaveAttemptAt = options.now();
  }

  function forgetPair(reason: CredentialNeedsSignIn): CredentialNeedsSignIn {
    pair = null;
    superseded = null;
    baseline = null;
    isUnsaved = false;
    endedBy = reason;
    return reason;
  }

  const endedElsewhere = (entry: EntryNow): boolean => entry === "gone" || entry === "replaced";

  /**
   * The first step of a refresh, holding the vault's lock: the pair to send, brought in line with
   * the vault. `send` is null when the vault had a pair that needs no refresh; `fromStore` says
   * the held pair came from the vault, so a refresh of it is not of this credential's own pair.
   */
  async function begin(): Promise<{ send: AppCredential | null; fromStore: boolean }> {
    // Asked before the vault is read: a sign-out counts even when the vault can't be opened.
    const entry = options.entryNow();
    if (endedElsewhere(entry)) {
      throw forgetPair(new CredentialNeedsSignIn("elsewhere"));
    }
    // Perhaps signed out: writing the pair, or using it, could undo that.
    if (entry === "unknown") throw new SettingsUnreadableError();
    if (!pair?.refreshToken) throw endedBy ?? new CredentialNeedsSignIn();

    let raw: string | null;
    try {
      raw = await options.store.get(options.key);
    } catch (err) {
      // An unsaved pair exists only in memory. When the keychain won't open,
      // refresh from memory rather than lose it; the save afterwards fails
      // the same way, so the pair stays unsaved and Try again stays offered.
      if (!isUnsaved || !(err instanceof SecretStoreError)) throw err;
      return { send: pair, fromStore: false };
    }
    const stored = raw === null ? null : parseStoredCredential(raw);
    if (stored !== null && isNewer(stored)) {
      adopt(stored);
      return { send: expiresSoon() ? stored : null, fromStore: true };
    }
    if (stored === null || isUnsaved) {
      // Refused: the refresh goes on from memory.
      await save(pair).catch(() => {});
    }
    return { send: pair, fromStore: false };
  }

  /** What `finish` acts on: a pair to save, or GitHub's refusal of the one sent. */
  type Answer = { pair: AppCredential } | { refusal: CredentialNeedsSignIn };

  /**
   * The last step of a refresh, and the whole of a save tried again: acts on `answer` under the
   * vault's lock, and is the only place that writes after a request or deletes. The settings are
   * asked before the vault is read. Whatever can't be read or written leaves a new pair held in
   * memory, unsaved, and deletes nothing. `force` lets a refused keychain be asked again.
   * Resolves `adopted` when the vault had another process's pair, now held; rejects with
   * `CredentialNeedsSignIn` when no pair is left.
   */
  async function finish(answer: Answer, force = false): Promise<"held" | "adopted"> {
    const settled = await options.store
      .exclusive(async (): Promise<"elsewhere" | "adopted" | "done" | null> => {
        const entry = options.entryNow();
        if (endedElsewhere(entry)) return "elsewhere";
        if (entry === "unknown") return null;
        if (force) options.store.allowAgain();
        const raw = await options.store.get(options.key);
        const stored = raw === null ? null : parseStoredCredential(raw);
        if (stored !== null && isNewer(stored)) {
          adopt(stored);
          return "adopted";
        }
        if ("pair" in answer) {
          await save(answer.pair);
        } else {
          // Best effort: the refused pair is of no use to anyone.
          if (stored !== null) await options.store.delete(options.key);
          refusedDeleted = true;
        }
        return "done";
      })
      .catch(() => null);
    if (settled === "adopted") return "adopted";
    // Without the lock the settings were not asked yet, and a sign-out counts all the same.
    if (settled === "elsewhere" || (settled === null && endedElsewhere(options.entryNow()))) {
      throw forgetPair(new CredentialNeedsSignIn("elsewhere"));
    }
    if ("refusal" in answer) {
      throw forgetPair(answer.refusal);
    }
    if (settled === null) keepUnsaved(answer.pair);
    return "held";
  }

  /** The request itself: GitHub's new pair or its refusal. Anything else rejects. */
  async function requestPair(old: AppCredential): Promise<Answer> {
    if (!old.refreshToken) throw new CredentialNeedsSignIn();
    const clientId = old.clientId ?? options.clientId ?? PURR_OAUTH_CLIENT_ID;
    if (!clientId.trim()) throw new Error("OAuth app client_id is not configured for refresh");
    const url = getAccessTokenUrl(options.profile);
    validateRefreshDestination(url, options.profile);
    const timeoutMs = options.timeoutMs ?? TOKEN_ENDPOINT_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    if (!sentTokens.includes(old.refreshToken)) sentTokens.push(old.refreshToken);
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
    // An answer that arrived whole counts even if the time limit passes meanwhile: the sent
    // token is used up, so the pair in it is the only one left.
    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      throw new RefreshTransientError("OAuth token refresh failed", { cause: err });
    }
    if (isErrorResponse(json)) {
      return {
        refusal: new CredentialNeedsSignIn(
          // GitHub answers a used-up or unknown refresh token with
          // incorrect_client_credentials; a wrong client ID is a 404.
          json.error === "bad_refresh_token" || json.error === "incorrect_client_credentials"
            ? "expired"
            : "refused",
          sanitizeRefreshError(json.error),
        ),
      };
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
    return {
      pair: {
        accessToken: json.access_token,
        refreshToken: json.refresh_token,
        expiresAt: options.now() + expiresIn * 1000,
        ...(refreshExpiresIn !== undefined
          ? { refreshTokenExpiresAt: options.now() + refreshExpiresIn * 1000 }
          : {}),
        clientId,
      },
    };
  }

  /**
   * One refresh: `begin` and `finish` hold the vault's lock, the request between them does not,
   * so a slow token endpoint holds up only other refreshes of this credential.
   *
   * Resolves `refreshed` when GitHub answered this credential's own refresh of the pair it held,
   * `adopted` when the pair now held came from storage (another process wrote it, and the pair's
   * owner is not known from this credential alone).
   */
  function refreshPair(): Promise<RefreshOutcome> {
    return options.store.refreshing(options.key, async (): Promise<RefreshOutcome> => {
      const { send, fromStore } = await options.store.exclusive(begin);
      if (send === null) return "adopted";
      const finished = await finish(await requestPair(send));
      return fromStore || finished === "adopted" ? "adopted" : "refreshed";
    });
  }
  /**
   * Saves an unsaved pair again, at most every `saveRetryMs`. It waits for a refresh under way,
   * so it only ever saves the newest pair. `force` is Try again: it clears the store's refusal
   * latch right before its own attempt, and never joins a background attempt that began before
   * it (one that read under the refusal it retries).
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
      .refreshing(options.key, async () => {
        if (!isUnsaved || !pair) return;
        if (!force && options.now() - lastSaveAttemptAt < saveRetryMs) return;
        await finish({ pair }, force);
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
    ended,
    canRefresh,
    expiresSoon,
    expired,
    tokenExpired,
    refresh,
    refreshing,
    unsaved,
    mayHoldOnlyCopy,
    outdatesVault,
    endOf,
    follow,
    retrySave,
  };
}
