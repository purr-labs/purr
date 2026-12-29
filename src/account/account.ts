import { randomUUID } from "node:crypto";
import { isIdentityTone, type IdentityTone } from "@purr/api-types";
import { hostProfile, type HostProfile } from "./hostProfile.ts";
import { fingerprint, type FingerprintStore } from "./fingerprints.ts";
import { inProcessRefreshing } from "./credentialLock.ts";
import { SecretStoreError, type SecretStore } from "./secrets.ts";
import {
  activeIdentity,
  createInMemorySettingsStore,
  nextAfter,
  normalizeIdentityLabel,
  setActive,
  sourceOf,
  upsertIdentity,
  withoutIdentity,
  type AccountMode,
  type AccountSettingsData,
  type SettingsStore,
  type StoredIdentity,
} from "./settings.ts";
import type { GhAccountList } from "./ghSource.ts";
import { isUnauthorized } from "../githubErrors.ts";
import { CredentialLockBusyError } from "./credentialLock.ts";
import {
  createAppCredential,
  CredentialNeedsSignIn,
  parseStoredCredential,
  RefreshTransientError,
  serializeCredential,
  SettingsUnreadableError,
  signInCopy,
  UNSAVED_REFUSED_AGAIN_WARNING,
  UNSAVED_ROTATION_WARNING,
  type AppCredential,
  type EntryNow,
  type RefreshOutcome,
} from "./appCredential.ts";

export type { AccountMode, SettingsStore, StoredIdentity };
export type Source = "gh" | "app" | "token";
export type Principal = { host: string; userId: string; login: string };
export type Viewer = { id: string; login: string };
/** An app credential, and the stored sign-in it was built from. */
type AppCredentialHandle = ReturnType<typeof createAppCredential> & StoredSignIn;
/** One sign-in as the settings store it: signing in again gives another `credentialAt`. */
type StoredSignIn = Pick<StoredIdentity, "userId" | "credentialAt">;

export {
  parseStoredCredential,
  serializeCredential,
  getAccessTokenUrl,
  validateRefreshDestination,
  sanitizeRefreshError,
} from "./appCredential.ts";
export type { AppCredential } from "./appCredential.ts";
export const isSamePrincipal = (
  a: Principal | null | undefined,
  b: Principal | null | undefined,
): boolean => Boolean(a && b && a.host === b.host && a.userId === b.userId);

export type AccountState =
  | {
      kind: "signed-out";
      reason: "none" | "user" | "rejected" | "keychain" | "mismatch";
      error?: string;
      keychainRetry?: true;
      /** The last keychain retry was refused again (beside `keychainRetry`); never compared as copy. */
      refusedAgain?: true;
    }
  | { kind: "unverified"; source: Source }
  | {
      kind: "signed-in";
      source: Source;
      principal: Principal;
      warning?: string;
      keychainRetry?: true;
    };

// Rotation keeps the generation, so a current lease's token can change;
// identity is fenced by generation and principal.
export interface Lease {
  readonly kind: "current" | "candidate"; // candidate: viewer validation of a credential not yet active
  readonly generation: number;
  readonly source?: Source;
  readonly profile: HostProfile;
  readonly principal: Principal | null;
  readonly writable: boolean; // captured: true only for a current lease of a signed-in, confirmed account
  readonly accountKey: string; // the issuing account's key(); another account's lease is never current
  authorize(url: string): string | null; // union of the profile's destinations; endpoint confinement is the transport's
}

export class AccountChangedError extends Error {
  constructor(message = "not dispatched") {
    super(message);
    this.name = "AccountChangedError";
  }
}

export class AuthAccountChangedError extends AccountChangedError {
  constructor(message = "Your GitHub account changed while signing in — try again.") {
    super(message);
    this.name = "AuthAccountChangedError";
  }
}

/** An identity operation on an account pinned to one identity; only the default account owns them. */
export class PinnedAccountError extends Error {
  constructor(message = "This account serves one identity and cannot change it") {
    super(message);
    this.name = "PinnedAccountError";
  }
}

/** What an account serves: the stored active identity, or exactly one stored identity. */
export type AccountServe = "active" | { userId: string };

export class SignedOutError extends Error {
  constructor(message = "signed out") {
    super(message);
    this.name = "SignedOutError";
  }
}

/** A credential that answers for another GitHub user than the identity it was read for. */
export class IdentityMismatchError extends Error {
  readonly expectedLogin: string;
  readonly actualLogin: string;
  constructor(expectedLogin: string, actualLogin: string) {
    super(mismatchCopy(expectedLogin, actualLogin));
    this.name = "IdentityMismatchError";
    this.expectedLogin = expectedLogin;
    this.actualLogin = actualLogin;
  }
}

/** GitHub refused this credential before (a remembered 401); `status` lets `isUnauthorized` see it. */
export class CredentialRejectedError extends Error {
  readonly status = 401;
  constructor(message = "GitHub refused this sign-in") {
    super(message);
    this.name = "CredentialRejectedError";
  }
}

export const mismatchCopy = (expectedLogin: string, actualLogin: string): string =>
  `purr was given a GitHub sign-in for @${actualLogin}, not @${expectedLogin}. Sign in again as @${expectedLogin}, or add @${actualLogin} as another identity.`;

export type IdentityStatus = "active" | "available" | "needs-sign-in";

export interface AccountScoped {
  name: string;
  reset(generation: number): void;
}

/** A login GitHub answered for this account's user under a current lease (a rename). */
export interface LoginObservation {
  login: string;
  userId: string;
  generation: number;
}

export interface Account {
  ready: Promise<void>; // first credential load + (if needed) verification attempt done
  host(): HostProfile;
  state(): AccountState;
  generation(): number;
  revision(): string; // opaque; changes iff generation changes
  /** Opaque, unique per account object in this process; today's boot nonce. */
  key(): string;
  serves(): AccountServe;
  lease(): Promise<Lease>; // awaits ready; refreshes the source if its TTL elapsed; rejects SignedOutError
  isCurrent(lease: Lease): boolean;
  canWrite(): boolean; // signed-in only
  whenWritable(): Promise<void>;
  reportUnauthorized(
    lease: Lease,
    sentFingerprint: string | null,
    opts?: { allowRefresh?: boolean },
  ): Promise<boolean>;
  lastKnownPrincipal(): Principal | null;
  onChange(
    listener: (c: {
      previous: Principal | null;
      next: Principal | null;
      generation: number;
    }) => void,
  ): () => void;
  registerScoped(entry: AccountScoped): () => void;
  /**
   * GitHub answered `viewer { login }` (and, where the query selects it, `id`) under `lease`.
   * When the lease is current, the account is signed in, any answered id equals the principal's,
   * and `login` differs from its principal's or its stored entry's, the listeners hear
   * `{ login, userId, generation }`. A fresh verification of the token raises the same
   * observation with GitHub's answer.
   * A differing login under a current lease is the same user: the token is fixed for the
   * generation and was verified for this `userId`. Changes nothing.
   */
  observeLogin(lease: Lease, viewer: { login: string; id?: string }): void;
  /** Not `onChange`: a rename keeps the user and the generation; `onChange` runs the transition path. */
  onLoginObserved(listener: (observed: LoginObservation) => void): () => void;
  /**
   * Adopts a renamed login in the step queue under the credential lock, only if the account is
   * still signed in as `observed.userId` in `observed.generation`: the in-memory principal, the
   * fingerprint entry of the current token, and the stored entry's `login` (never `ghAccount`).
   * No generation move, no transition, no scoped reset. True when anything changed.
   */
  adoptLogin(observed: LoginObservation): Promise<boolean>;
  /**
   * Updates a stored identity's display label and/or color atomically under the credential lock
   * without bumping generation. Returns false when `userId` is not stored.
   */
  updateIdentityProfile(
    userId: string,
    patch: { label?: string | null; color?: IdentityTone },
  ): Promise<boolean>;
  identities(): StoredIdentity[];
  /**
   * The user id of the stored identity this account serves: in active mode the stored
   * active identity, whether signed in, unverified or signed out with its entry kept; in
   * pinned mode its own user while stored. Null when none is stored, and for a legacy gh
   * install whose user is not known yet. From the last settings snapshot this account
   * read: no new settings, keychain or gh read.
   */
  storedUserId(): string | null;
  /**
   * The user this account's state, revision and caches are of: the one loaded, also while the
   * settings name another. Signed out, it is the stored one, whose sign-out that is; null while
   * `behind()`, as the one left is served no more and the next not yet. In memory while anyone is
   * signed in.
   */
  servedUserId(): string | null;
  /**
   * Whether another purr changed the sign-in this account serves and it has not followed: the next
   * lease will, with a new revision, or one is loading it now (perhaps behind a keychain prompt).
   * Settings that can't be read say nothing. Reads the settings, no credential.
   */
  behind(): boolean;
  /**
   * Whether `userId`, whom this account serves, is still stored with the sign-in it loaded (stored
   * at all, while it is signed out), whoever is active. What was read by a sign-in that was replaced
   * or removed is shown no more. Reads the settings, no credential.
   */
  signInStands(userId: string): boolean;
  /**
   * A legacy install whose identity entry is not written yet, by the settings as they are
   * now: its signed-in user is not in `identities()` but is still the one it serves. False
   * for any account the stored identities describe. Reads no credential.
   */
  legacyUnrecorded(): boolean;
  /**
   * Status for Settings: the active identity is "needs-sign-in" while the account is signed out,
   * for any reason (none included) and whoever was signed in then: one that waits for the user (a
   * sign-out here, a refused keychain) holds for an identity another purr makes active too. Not
   * while the account is `behind()`: it has yet to try that sign-in.
   */
  identityStatus(userId: string): IdentityStatus;
  /** false while the active identity is unconfirmed, and from boot while settings are in a legacy gh mode not yet migrated */
  confirmed(): boolean;
  /** resolves when the active identity becomes confirmed; rejects SignedOutError on sign-out, AccountChangedError on a principal change */
  whenConfirmed(): Promise<void>;
  /**
   * Confirms a stored identity's source, active or not; refuses (AccountChangedError) one that
   * is not stored. No generation bump: a non-active identity's pinned account reads the flag on
   * its next lease or `confirmed()`.
   */
  confirm(userId: string): Promise<void>;
  /** verifies the stored credential first; transitions only on success, otherwise stays and throws */
  activateIdentity(userId: string): Promise<Principal>;
  removeIdentity(userId: string): Promise<void>;
  /** gh's accounts for this host, through the injected lister; unsupported when none is wired. */
  ghAccounts(): Promise<GhAccountList>;
  /** `ghAccount` must come from `ghAccounts()`; null only when listing is unsupported (gh's active account) */
  useGh(
    ghAccount: string | null,
  ): Promise<{ principal: Principal; replaced: StoredIdentity | null }>;
  activate(
    source: "app" | "token",
    tokenOrCredential: string | AppCredential,
    opts?: { expectedGeneration?: number; signal?: AbortSignal },
  ): Promise<{ principal: Principal; replaced: StoredIdentity | null }>;
  /** removeIdentity(active); with no active identity, signs out */
  signOut(): Promise<void>;
  credentialStorage(): "keychain" | "file" | null;
  retryKeychain(): Promise<void>;
  /**
   * Ends this account for good, at once: its generation advances and it is signed out, so no
   * lease it issued authorizes another request (one already sent may finish), and it never
   * signs in again. For an account whose identity was removed. No listener hears it.
   */
  retire(): void;
  /**
   * For a pinned account: whether it may be retired, by its own read of the settings. False while
   * its identity is stored, and while the settings can't be read: they can't say whether it is, and
   * this account may hold the only copy of its credential.
   */
  retirable(): boolean;
}

/** A keychain refusal's wording on `platform`: what refused, and what the user does next. */
const keychainRefusalParts = (
  platform: NodeJS.Platform,
  again: boolean,
): { refused: string; next: string } =>
  platform === "darwin"
    ? {
        refused: again
          ? "macOS refused again, so purr still can't open"
          : "macOS didn't let purr open",
        next: "Choose Try again and pick Always Allow when your Mac asks",
      }
    : {
        refused: again
          ? "The system keychain refused again, so purr still can't open"
          : "The system keychain didn't let purr open",
        next: "Unlock it and choose Try again",
      };

/**
 * The secret store name of one GitHub user's stored credential on a host. Every read, write,
 * delete and migration of a stored credential names it through this helper; vault names are
 * opaque, nothing parses them.
 */
export const credentialName = (host: string, userId: string): string => `${host}:${userId}`;

/**
 * The names whose credential an older purr may have left in its own keychain item (one item
 * per identity): every stored App or token identity, plus the active user of a legacy explicit
 * sign-in whose identity entry was never written. gh identities never had one.
 */
export const legacyCredentialNames = (host: string, saved: AccountSettingsData): string[] => {
  const names = new Set<string>();
  for (const identity of saved.identities ?? []) {
    if (identity.source === "app" || identity.source === "token") {
      names.add(credentialName(host, identity.userId));
    }
  }
  if (
    typeof saved.mode === "object" &&
    (saved.mode.source === "app" || saved.mode.source === "token") &&
    saved.activeUserId
  ) {
    names.add(credentialName(host, saved.activeUserId));
  }
  return [...names];
};

/** The sign-in screen's copy. `again`: the user's own Try again was refused too. */
export const keychainRefusalCopy = (
  platform: NodeJS.Platform = process.platform,
  opts?: { again?: boolean },
): string => {
  const { refused, next } = keychainRefusalParts(platform, opts?.again === true);
  return `${refused} your saved GitHub sign-in. ${next}, or use GitHub CLI below, which doesn't need the keychain.`;
};

/**
 * The copy naming these stored identities' logins (Settings' warning and a tab's
 * `keychainRefused`); `again`: the variant after a refused retry.
 */
export const keychainRefusalWarning = (
  logins: readonly string[],
  opts?: { again?: boolean; platform?: NodeJS.Platform },
): string => {
  const { refused, next } = keychainRefusalParts(
    opts?.platform ?? process.platform,
    opts?.again === true,
  );
  const named = logins.map((login) => `@${login}`).join(", ");
  return `${refused} the saved GitHub sign-in for ${named}. ${next}.`;
};

function authorizeUrl(token: string, profile: HostProfile, url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  // Must have no userinfo
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  const entries = [profile.rest, profile.graphql, profile.uploads, profile.web].filter(
    (e): e is string => e !== null,
  );

  for (const entry of entries) {
    let entryUrl: URL;
    try {
      entryUrl = new URL(entry);
    } catch {
      continue;
    }

    if (parsed.protocol !== entryUrl.protocol) continue;
    if (parsed.hostname !== entryUrl.hostname) continue;
    if (parsed.port !== entryUrl.port) continue;

    // For every current profile, authorization is host-level (the API origin or web origin
    // subsumes all paths); endpoint confinement belongs to the transport.
    return token;
  }

  return null;
}

type GhRead = { token: string; pinnedFallback: boolean };

/** Settings without `activeUserId` (an absent key, not `undefined`). */
const withoutActive = (data: AccountSettingsData): AccountSettingsData => {
  const next: AccountSettingsData = { mode: data.mode };
  if (data.identities !== undefined) next.identities = data.identities;
  return next;
};

/** The active identity's entry; none while signed out. */
const activeIn = (saved: AccountSettingsData): StoredIdentity | null =>
  saved.mode === "signed-out" ? null : activeIdentity(saved);

/**
 * Settings from before identities that name gh as the source: {source:"gh"} as an older
 * useGh() wrote it, or "auto" from an install with prior state. A fresh install ("auto",
 * nothing on disk) is not one: it reads nothing from gh.
 */
const isLegacyGhMode = (saved: AccountSettingsData, hasPriorState: () => boolean): boolean =>
  activeIn(saved) === null &&
  sourceOf(saved.mode) === "gh" &&
  (saved.mode !== "auto" || (saved.identities === undefined && hasPriorState()));

export const createAccount = (deps: {
  host: string;
  /** One gh read; `ghAccount` pins it (`--user`), null reads gh's active account. */
  readGhToken: (host: string, ghAccount: string | null) => Promise<string | null>;
  /** gh's accounts for the host; used to name the gh account a legacy install migrates to. */
  listGhAccounts?: (host: string) => Promise<GhAccountList>;
  fetchViewer: (lease: Lease) => Promise<Viewer>;
  fingerprints: FingerprintStore;
  now: () => number;
  ttlMs?: number;
  settings?: SettingsStore;
  secrets?: SecretStore;
  /** Prior purr state exists on disk: a bare "auto" is then a legacy gh install, not a fresh one. */
  hasPriorState?: () => boolean;
  /** Upper bound on how long a lease waits for a rotated token's verification. */
  viewerTimeoutMs?: number;
  clientId?: string;
  fetch?: typeof fetch;
  onRefreshNetworkError?: (err: RefreshTransientError) => void;
  platform?: NodeJS.Platform;
  serve?: AccountServe;
}): Account => {
  const serve: AccountServe = deps.serve ?? "active";
  const profile = hostProfile(deps.host);
  const ttlMs = deps.ttlMs ?? 60_000;
  const viewerTimeoutMs = deps.viewerTimeoutMs ?? 10_000;
  const accountKey = randomUUID();
  const customFetch = deps.fetch ?? globalThis.fetch;
  const platform = deps.platform ?? process.platform;
  const copy = keychainRefusalCopy(platform);
  const refusedAgainCopy = keychainRefusalCopy(platform, { again: true });

  const settings = deps.settings ?? createInMemorySettingsStore({ mode: "auto" });
  // The stored user in the settings this account last read or wrote, taken at read time so
  // no caller's later change to those settings moves it: `storedUserId()` answers from it,
  // so routing a request reads nothing. Every read and write here goes through this store.
  let storedUser: string | null = null;
  const settingsStore: SettingsStore = {
    get(): AccountSettingsData {
      const saved = settings.get();
      storedUser = storedUserIn(saved);
      return saved;
    },
    read(): ReturnType<SettingsStore["read"]> {
      const read = settings.read();
      if (read.kind === "ok") storedUser = storedUserIn(read.data);
      return read;
    },
    set(data: AccountSettingsData): void {
      settings.set(data);
      storedUser = storedUserIn(data);
    },
  };
  const hasPriorState = deps.hasPriorState ?? (() => false);
  let inMemoryChain: Promise<void> = Promise.resolve();
  const inMemorySecrets: SecretStore = {
    kind: "keychain",
    allowAgain(): void {},
    async get(): Promise<string | null> {
      return null;
    },
    async set(): Promise<void> {},
    async delete(): Promise<void> {},
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = inMemoryChain.then(fn, fn);
      inMemoryChain = next.then(
        () => {},
        () => {},
      );
      return next;
    },
    refreshing: inProcessRefreshing(),
  };
  const secretStore = deps.secrets ?? inMemorySecrets;

  let currentGeneration = 1;
  let state: AccountState = { kind: "signed-out", reason: "none" };
  let currentToken: string | null = null;
  let appCredential: AppCredentialHandle | null = null;
  let lastReadTime = 0;
  let lastViewerAttemptTime = 0;
  let lastPrincipal: Principal | null = null;
  let lastKnown: Principal | null = null;
  let lastRejectedToken: string | null = null;
  let refreshedThenRefusedToken: string | null = null;
  let refreshedDuringVerifyToken: string | null = null;
  // Another user's token while a mismatch is pending: not re-verified on every TTL.
  let mismatchToken: string | null = null;
  // Settings are in a legacy gh mode ("auto" with prior state, or {source:"gh"}) not yet
  // migrated to a pinned identity. gh is read unpinned until the first verified principal.
  let legacyGh = serve === "active" && isLegacyGhMode(settingsStore.get(), hasPriorState);
  // A legacy app/token install whose identity entry is not written yet.
  let legacyExplicit: { source: "app" | "token"; userId: string } | null = null;
  // The user's last Try again was refused too; any state change clears it.
  let refusedAgain = false;
  // `ready` has resolved: transitions from here on are seen by callers.
  let booted = false;
  // The user this process's state and token are for (signed in, or unverified with a known
  // expected user); null while signed out. Settings are shared with other purr processes, so
  // the stored active identity can differ from it until this process follows the change.
  let servedUserId: string | null = null;
  // `retire()` ran: signed out for good.
  let retired = false;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: rejected auth fingerprints
  const rejectedFingerprints = new Set<string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: account scoped cache and controller listeners
  const scopedEntries = new Set<AccountScoped>();

  // oxlint-disable-next-line purr/no-adhoc-state -- registry: account transition listeners
  const listeners = new Set<
    (c: { previous: Principal | null; next: Principal | null; generation: number }) => void
  >();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: login rename listeners
  const loginListeners = new Set<(observed: LoginObservation) => void>();
  let writableWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];
  let confirmWaiters: {
    principal: Principal | null;
    resolve: () => void;
    reject: (err: Error) => void;
  }[] = [];

  let stepQueue: Promise<void> = Promise.resolve();

  function enqueueStep<T>(fn: () => Promise<T>): Promise<T> {
    const result = stepQueue.then(fn, fn);
    stepQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function notifyListeners(change: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }): void {
    for (const listener of listeners) {
      listener(change);
    }
  }

  function resolveWritableWaiters(): void {
    const waiters = writableWaiters;
    writableWaiters = [];
    for (const { resolve } of waiters) {
      resolve();
    }
  }

  function rejectWritableWaiters(): void {
    const waiters = writableWaiters;
    writableWaiters = [];
    for (const { reject } of waiters) {
      reject(new SignedOutError("Account signed out"));
    }
  }

  /**
   * The identity this account serves, as `saved` stores it: the active identity, or, when
   * pinned, the entry for its user (null once removed). Every credential path reads it here.
   */
  function served(saved: AccountSettingsData): {
    entry: StoredIdentity | null;
    source: Source | null;
    userId: string | null;
  } {
    if (serve === "active") {
      return {
        entry: activeIn(saved),
        source: sourceOf(saved.mode),
        userId: saved.activeUserId ?? null,
      };
    }
    const entry = saved.identities?.find((i) => i.userId === serve.userId) ?? null;
    return { entry, source: entry?.source ?? null, userId: entry?.userId ?? null };
  }

  function activeEntry(): StoredIdentity | null {
    return served(settingsStore.get()).entry;
  }

  /**
   * The stored identity's user in `saved`. Not `servedUserId`, which is null while signed
   * out: a signed-out identity whose entry is kept is still the one this account serves.
   */
  function storedUserIn(saved: AccountSettingsData): string | null {
    return (serve === "active" ? activeIn(saved) : served(saved).entry)?.userId ?? null;
  }

  /** The stored fields this account loaded its credential from; a change means reload. */
  type LoadedFrom = Pick<StoredIdentity, "userId" | "source" | "ghAccount" | "credentialAt">;
  // From the settings snapshot read before the credential read, or the entry this process
  // wrote with the credential it serves; null: no entry.
  let loadedFrom: LoadedFrom | null = null;

  function rememberLoaded(entry: StoredIdentity | null): void {
    loadedFrom =
      entry === null
        ? null
        : {
            userId: entry.userId,
            source: entry.source,
            ghAccount: entry.ghAccount,
            credentialAt: entry.credentialAt,
          };
  }

  /** Records the active entry as it is now, after this process stored the credential it serves. */
  function rememberActive(): void {
    if (serve === "active") rememberLoaded(activeEntry());
  }

  /** Whether `entry` is another sign-in than the one loaded: from another source, or made anew. */
  function isAnotherSignIn(entry: StoredIdentity, loaded: LoadedFrom): boolean {
    return entry.source !== loaded.source || entry.credentialAt !== loaded.credentialAt;
  }

  /**
   * The default account's stored active entry is not the one it loaded: another identity, or
   * a new sign-in of the same one (a new `credentialAt`).
   */
  function activeEntryChanged(entry: StoredIdentity | null): boolean {
    if (entry === null || loadedFrom === null) return entry !== null || loadedFrom !== null;
    return entry.userId !== loadedFrom.userId || isAnotherSignIn(entry, loadedFrom);
  }

  /** A pinned account's stored entry is not the one it loaded: it vanished, appeared or changed. */
  function pinnedEntryChanged(entry: StoredIdentity | null): boolean {
    if (entry === null || loadedFrom === null) return entry !== null || loadedFrom !== null;
    return entry.ghAccount !== loadedFrom.ghAccount || isAnotherSignIn(entry, loadedFrom);
  }

  function confirmedIn(saved: AccountSettingsData): boolean {
    if (legacyGh) return false;
    const entry = served(saved).entry;
    // A pinned account with no stored entry has nothing confirmed.
    if (entry === null) return serve === "active";
    // Another process made another identity active: its flag says nothing about this one.
    if (servedUserId !== null && entry.userId !== servedUserId) return false;
    return entry.confirmed;
  }

  /**
   * The stored active identity is no longer the one this process serves: another purr
   * process switched, added or signed out. Never a rotation: a token is only ever served
   * for the principal it was verified for.
   */
  function changedElsewhere(saved: AccountSettingsData): boolean {
    // Pinned: follows its own entry, signed in or signed out (a re-sign-in revives it).
    if (serve !== "active") return pinnedEntryChanged(served(saved).entry);
    if (legacyGh) return false;
    const entry = served(saved).entry;
    if (state.kind === "signed-out") {
      // A refused or missing credential is read again only once its entry changed (another
      // process signed in again), never while unchanged. An explicit sign-out stays signed
      // out, and a refused keychain waits for Try again.
      if (state.reason !== "rejected" && state.reason !== "none") return false;
      return activeEntryChanged(entry);
    }
    if (servedUserId === null) return false;
    if (entry === null) {
      // A legacy app/token install whose entry is not written yet still serves its user.
      return !(
        legacyExplicit?.userId === servedUserId &&
        saved.mode !== "signed-out" &&
        saved.activeUserId === servedUserId
      );
    }
    return entry.userId !== servedUserId || !signInStands(saved, servedUserId);
  }

  /**
   * Whether `userId`, whom this account serves, is still stored with the sign-in loaded here,
   * whoever is active. The same identity signed in again elsewhere is not: its new credential
   * replaces the loaded one. A refreshed pair is no new sign-in.
   */
  function signInStands(saved: AccountSettingsData, userId: string): boolean {
    const entry = saved.identities?.find((i) => i.userId === userId);
    if (!entry) return false;
    if (state.kind === "signed-out") return true;
    if (entry.source !== state.source) return false;
    return loadedFrom?.userId !== userId || !isAnotherSignIn(entry, loadedFrom);
  }

  /** Generations taken by leaving a sign-in while a switch made here was loading. */
  let generationsLeft = 0;
  /** The generation as a switch made here counts it: what it moves by itself is no other change. */
  const generationOfChoice = (): number => currentGeneration - generationsLeft;

  /** The sign-in left is gone and the next is being read, until a transition says what it came to. */
  let loadingNext = false;

  function isBehind(): boolean {
    if (retired || !booted) return false;
    if (loadingNext) return true;
    // A refused keychain waits for Try again, a pinned account's too, though its leases read it.
    if (state.kind === "signed-out" && state.reason === "keychain") return false;
    const { kind, data } = settingsStore.read();
    return kind === "ok" && changedElsewhere(data);
  }

  function servedUser(): string | null {
    if (state.kind === "signed-out") return serve === "active" && isBehind() ? null : storedUser;
    // Signed in, and its entry is not written down yet.
    if (storedUser === null && (legacyGh || legacyExplicit?.userId === servedUserId)) return null;
    return servedUserId ?? storedUser;
  }

  /**
   * Follows an account change made elsewhere with full transitions: signed out, then the new active
   * identity loaded. False while a switch made here is loading: the choice made here is the one that
   * counts, and following would end it. The user before is served until then, unless `saved` has their
   * sign-in no more: that is left at once, and nothing loaded in its place.
   */
  async function followElsewhere(saved: AccountSettingsData): Promise<boolean> {
    if (switchesLoading > 0) {
      if (servedUserId !== null && !signInStands(saved, servedUserId)) {
        // Should the switch fail, whoever is active then is loaded.
        rememberLoaded(null);
        generationsLeft++;
        transition({ kind: "signed-out", reason: "none" }, null);
      }
      return false;
    }
    appCredential = null;
    // A signed-out account reloads without a transition, but a pending fallback check was
    // for the entry it is leaving.
    const entry = activeEntry();
    if (state.kind !== "signed-out") {
      transition({ kind: "signed-out", reason: "none" }, null, { loadingNext: entry !== null });
    } else {
      dropCandidate();
      loadingNext = entry !== null;
    }
    try {
      await loadNext(entry);
    } finally {
      if (loadingNext) {
        // It came to no other state, or to one nobody was told of.
        loadingNext = false;
        if (!retired) {
          notifyListeners({ previous: null, next: null, generation: currentGeneration });
        }
      }
    }
    return true;
  }

  async function loadNext(entry: StoredIdentity | null): Promise<void> {
    lastReadTime = deps.now();
    if (entry === null || entry.source === "gh") rememberLoaded(entry);
    if (entry === null) return;
    if (entry.source === "gh") {
      await handleGhRead(await readGhEntry(entry), entry);
    } else {
      await loadStoredAppCredential();
    }
  }

  function isConfirmed(): boolean {
    return confirmedIn(settingsStore.get());
  }

  function settleConfirmWaiters(next: AccountState): void {
    if (confirmWaiters.length === 0) return;
    if (next.kind === "signed-out") {
      const waiters = confirmWaiters;
      confirmWaiters = [];
      for (const w of waiters) w.reject(new SignedOutError("Account signed out"));
      return;
    }
    if (next.kind !== "signed-in") return;
    const confirmed = isConfirmed();
    const keep: typeof confirmWaiters = [];
    for (const w of confirmWaiters) {
      if (w.principal !== null && !isSamePrincipal(w.principal, next.principal)) {
        w.reject(new AccountChangedError("Account changed"));
      } else if (confirmed) {
        w.resolve();
      } else {
        keep.push(w);
      }
    }
    confirmWaiters = keep;
  }

  function resolveConfirmWaitersIfConfirmed(): void {
    if (!isConfirmed()) return;
    const waiters = confirmWaiters;
    confirmWaiters = [];
    for (const w of waiters) w.resolve();
  }

  function makeLease(
    kind: "current" | "candidate",
    token: string,
    principal: Principal | null,
    gen = currentGeneration,
  ): Lease {
    const saved = settingsStore.get();
    const lease: Lease = {
      kind,
      generation: gen,
      source: served(saved).source ?? undefined,
      profile,
      principal,
      writable: kind === "current" && principal !== null && confirmedIn(saved),
      accountKey,
      authorize(url: string) {
        const activeToken = kind === "current" ? (isCurrent(lease) ? currentToken : null) : token;
        if (!activeToken) return null;
        return authorizeUrl(activeToken, profile, url);
      },
    };
    return lease;
  }

  interface InFlightVerification {
    readonly promise: Promise<void>;
    token: string;
    readonly gen: number;
    wait(): Promise<void>;
    resolve(): void;
    cancel(err: Error): void;
  }

  let inFlightVerification: InFlightVerification | null = null;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight unauthorized reporting
  const inFlightReportUnauthorizedByGen = new Map<number, Promise<boolean>>();

  /**
   * A new token for the signed-in identity whose fingerprint is unknown: verified with a
   * candidate lease while state, generation and the current token stay as they are.
   */
  interface Candidate {
    readonly token: string;
    readonly fp: string;
    readonly gen: number;
    readonly base: string | null; // currentToken when the candidate arrived
    readonly userId: string; // the identity it must answer for
    // A signed-out candidate (an unknown fallback token) signs in only once verified.
    readonly signedIn: boolean;
    // Started by boot: settled before `ready`, it settles as part of boot (no new generation).
    readonly boot: boolean;
    readonly dropped: PromiseWithResolvers<void>;
    flight: Promise<void> | null; // set while a verification runs
    retryAt: number;
  }

  let candidate: Candidate | null = null;

  function dropCandidate(): void {
    const c = candidate;
    if (!c) return;
    candidate = null;
    c.dropped.resolve();
  }

  function candidateHolds(c: Candidate): boolean {
    return (
      candidate === c &&
      currentGeneration === c.gen &&
      currentToken === c.base &&
      (c.signedIn ? state.kind === "signed-in" : state.kind === "signed-out")
    );
  }

  function launchCandidate(c: Candidate): void {
    const run = runCandidate(c).finally(() => {
      c.flight = null;
    });
    c.flight = Promise.race([run, c.dropped.promise]);
  }

  /** `retryAt`: already tried (and failed transiently); the first try waits until then. */
  function startCandidate(
    token: string,
    userId: string,
    opts?: { retryAt?: number; boot?: boolean },
  ): void {
    if (candidate?.token === token) return; // already pending (or waiting out its retry)
    dropCandidate();
    const c: Candidate = {
      token,
      fp: fingerprint(token),
      gen: currentGeneration,
      base: currentToken,
      userId,
      signedIn: state.kind === "signed-in",
      boot: opts?.boot === true,
      dropped: Promise.withResolvers<void>(),
      flight: null,
      retryAt: opts?.retryAt ?? 0,
    };
    candidate = c;
    if (opts?.retryAt === undefined) launchCandidate(c);
  }

  async function runCandidate(c: Candidate): Promise<void> {
    const candidateLease = makeLease("candidate", c.token, null, c.gen);
    let viewer: Viewer;
    try {
      viewer = await deps.fetchViewer(candidateLease);
    } catch (err: unknown) {
      if (!candidateHolds(c)) return;
      if (isUnauthorized(err)) {
        candidate = null;
        rejectedFingerprints.add(c.fp);
        if (!c.signedIn) {
          lastRejectedToken = c.token;
          if (state.kind !== "signed-out" || state.reason !== "rejected") {
            transition({ kind: "signed-out", reason: "rejected" }, null, bootPart(c));
          }
          return;
        }
        // The current token stays only if it is not itself rejected.
        if (currentToken !== null && rejectedFingerprints.has(fingerprint(currentToken))) {
          lastRejectedToken = currentToken;
          appCredential = null;
          transition({ kind: "signed-out", reason: "rejected" }, null);
        }
        return;
      }
      // Transient: keep the current token; the next lease retries after 5 s.
      c.retryAt = deps.now() + 5_000;
      return;
    }
    if (!candidateHolds(c)) return;
    candidate = null;
    const principal: Principal = { host: profile.host, userId: viewer.id, login: viewer.login };
    try {
      deps.fingerprints.set(c.fp, principal);
    } catch {
      // persistence failure ignored
    }
    if (viewer.id === c.userId) {
      if (!c.signedIn) {
        transition({ kind: "signed-in", source: "gh", principal }, c.token, bootPart(c));
        return;
      }
      currentToken = c.token; // rotation: same user, no transition
      return;
    }
    signOutMismatch(c.userId, principal, c.token, c.signedIn ? undefined : bootPart(c));
  }

  /** A boot candidate that settles before `ready` resolves is still part of boot. */
  function bootPart(c: Candidate): { boot: boolean } | undefined {
    return c.boot && !booted ? { boot: true } : undefined;
  }

  /** Waits for a running candidate, bounded by the viewer timeout. */
  async function awaitCandidate(): Promise<void> {
    const c = candidate;
    if (!c?.flight || c.gen !== currentGeneration) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, viewerTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([c.flight, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  function clearInFlightVerification(nextState?: AccountState, nextToken?: string | null): void {
    if (!inFlightVerification) return;
    const current = inFlightVerification;
    inFlightVerification = null;

    if (nextState) {
      if (nextState.kind === "signed-out") {
        current.cancel(new SignedOutError("Account signed out"));
      } else if (nextState.kind === "signed-in" && current.token === nextToken) {
        current.resolve();
      } else {
        current.cancel(new AccountChangedError("Account changed"));
      }
    }
  }

  function startVerification(
    source: Source,
    token: string,
    gen: number,
    fp: string,
    expected: string | null,
  ): void {
    const waiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
    let settled = false;

    const verifyPromise = verifyCandidate(source, token, gen, fp, expected);

    const record: InFlightVerification = {
      promise: verifyPromise,
      token,
      gen,
      wait() {
        if (settled) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          waiters.add({ resolve, reject });
        });
      },
      resolve() {
        if (settled) return;
        settled = true;
        for (const w of waiters) {
          w.resolve();
        }
        waiters.clear();
      },
      cancel(err: Error) {
        if (settled) return;
        settled = true;
        for (const w of waiters) {
          w.reject(err);
        }
        waiters.clear();
      },
    };

    inFlightVerification = record;

    void verifyPromise.finally(() => {
      record.resolve();
      if (inFlightVerification === record) {
        inFlightVerification = null;
      }
    });
  }

  async function awaitInFlightVerification(): Promise<void> {
    const current = inFlightVerification;
    if (
      currentState().kind === "unverified" &&
      current !== null &&
      current.token === currentToken &&
      current.gen === currentGeneration
    ) {
      await current.wait();
    }
  }

  // Rule: boot (runInitialLoad) initializes state at generation 1 without bumping generation or notifying listeners.
  // `userId`: whom an unverified token is expected to answer for, when it is known. It belongs to the
  // load that read the token: the settings may name another user by now.
  function transition(
    next: AccountState,
    token: string | null,
    opts?: { boot?: boolean; userId?: string; loadingNext?: boolean },
  ): void {
    // A retired account stays signed out: a load or check still running never revives it.
    if (retired) return;
    // The credential lost its pair before its account could be served.
    const ended = next.kind === "signed-out" ? null : appCredential?.ended();
    if (ended) {
      transition(signedOutAfter(ended), null, opts);
      return;
    }
    refusedAgain = false;
    // A boot-style transition tells no listener, so what follows it still has to.
    loadingNext = opts?.loadingNext === true || (loadingNext && opts?.boot === true);
    mismatchToken = null;
    dropCandidate();
    clearInFlightVerification(next, token);

    const previous = lastPrincipal;
    const isBoot = opts?.boot === true;

    if (!isBoot) {
      currentGeneration++;
    }

    state = next;
    currentToken = token;
    if (token !== refreshedThenRefusedToken) {
      refreshedThenRefusedToken = null;
    }
    if (next.kind === "signed-in" || next.kind === "signed-out") {
      refreshedDuringVerifyToken = null;
    }

    servedUserId =
      next.kind === "signed-in"
        ? next.principal.userId
        : next.kind === "unverified"
          ? (opts?.userId ?? null)
          : null;

    let nextPrincipal: Principal | null = null;
    if (next.kind === "signed-in") {
      nextPrincipal = next.principal;
      lastPrincipal = next.principal;
      lastKnown = next.principal;
      resolveWritableWaiters();
    } else {
      lastPrincipal = null;
      if (next.kind === "signed-out") {
        appCredential = null;
        rejectWritableWaiters();
      }
    }
    settleConfirmWaiters(next);
    joinRefreshUnderWay();

    if (!isBoot) {
      for (const scoped of scopedEntries) {
        try {
          scoped.reset(currentGeneration);
        } catch (error) {
          console.error(`purr: account-scoped entry ${scoped.name} threw in reset:`, error);
        }
      }
    }

    if (!isBoot && !(next.kind === "unverified" && previous === null)) {
      notifyListeners({
        previous,
        next: nextPrincipal,
        generation: currentGeneration,
      });
    }
  }

  function retire(): void {
    if (retired) return;
    const next: AccountState = { kind: "signed-out", reason: "none" };
    dropCandidate();
    clearInFlightVerification(next, null);
    // The generation moves even when already signed out: every lease issued is stale now.
    currentGeneration++;
    retired = true;
    refusedAgain = false;
    mismatchToken = null;
    state = next;
    currentToken = null;
    appCredential = null;
    servedUserId = null;
    lastPrincipal = null;
    rejectWritableWaiters();
    settleConfirmWaiters(next);
  }

  /** Signed out because the source answered for another user than `userId`; that token is remembered. */
  function signOutMismatch(
    userId: string,
    other: Principal,
    token: string,
    opts?: { boot?: boolean },
  ): void {
    if (state.kind === "signed-out" && state.reason === "mismatch") {
      mismatchToken = token;
      return;
    }
    const entry = settingsStore.get().identities?.find((i) => i.userId === userId);
    const expected = entry?.login ?? lastKnown?.login ?? other.login;
    appCredential = null;
    transition(
      { kind: "signed-out", reason: "mismatch", error: mismatchCopy(expected, other.login) },
      null,
      opts,
    );
    mismatchToken = token;
  }

  /** A refresh replaced `token` while its user's first check ran: the new one is checked instead. */
  async function verifyRotated(
    source: Source,
    token: string,
    gen: number,
    expected: string | null,
  ): Promise<void> {
    if (currentGeneration !== gen || state.kind !== "unverified") return;
    if (currentToken === null || currentToken === token) return;
    await verifyCandidate(source, currentToken, gen, fingerprint(currentToken), expected);
  }

  /** The token of an unverified account after a refresh; a check under way is then of this one. */
  function setUnverifiedToken(token: string): void {
    if (inFlightVerification?.gen === currentGeneration) inFlightVerification.token = token;
    currentToken = token;
  }

  async function verifyCandidate(
    source: Source,
    token: string,
    gen: number,
    fp: string,
    expected: string | null,
  ): Promise<void> {
    const candidateLease = makeLease("candidate", token, null, gen);

    try {
      const viewer = await deps.fetchViewer(candidateLease);

      // C1 check after await: bail out if token or generation changed while in flight
      if (currentToken !== token || currentGeneration !== gen) {
        await verifyRotated(source, token, gen, expected);
        return;
      }

      const principal: Principal = {
        host: profile.host,
        userId: viewer.id,
        login: viewer.login,
      };
      // I1: persistence failure is non-fatal
      try {
        deps.fingerprints.set(fp, principal);
      } catch {
        // persistence failure ignored
      }
      if (expected !== null && principal.userId !== expected) {
        signOutMismatch(expected, principal, token);
        return;
      }
      transition({ kind: "signed-in", source, principal }, token);
      const signedIn = currentGeneration;
      await settleLegacy();
      // GitHub's answer is the current login: a stored entry still naming the old one (renamed
      // while purr was closed, or while the keychain refused it) is a rename, as on a read.
      announceLogin({ login: principal.login, userId: principal.userId, generation: signedIn });
    } catch (err: unknown) {
      // GitHub refuses a token once its refresh is answered, which may not be published yet.
      if (appCredential && appTokenChanged(appCredential)) {
        await ownRefreshSettled(appCredential, gen);
      }
      // C1 check after await
      if (currentToken !== token || currentGeneration !== gen) {
        await verifyRotated(source, token, gen, expected);
        return;
      }

      if (isUnauthorized(err)) {
        if (source === "app") {
          const credential = appCredential;
          let currentCredToken: string | null = null;
          if (credential) {
            try {
              currentCredToken = credential.current();
            } catch {
              currentCredToken = null;
            }
          }
          if (
            credential?.canRefresh() &&
            currentCredToken === token &&
            refreshedDuringVerifyToken !== token
          ) {
            let refreshed = false;
            try {
              refreshed = await refreshAppToken();
            } catch {
              lastViewerAttemptTime = deps.now();
              return;
            }
            if (currentGeneration !== gen || state.kind === "signed-out") {
              return;
            }
            if (refreshed && currentToken !== token) {
              // Only what a refusal was answered with: a token renewed for its age may be refreshed.
              refreshedDuringVerifyToken = currentToken;
              await verifyRotated(source, token, gen, expected);
              return;
            }
          }
          clearAndSignOutRejected(signInCopy("refused"));
          return;
        }
        // M3: Remember rejected token's fingerprint
        rejectedFingerprints.add(fp);
        lastRejectedToken = token;
        appCredential = null;
        transition({ kind: "signed-out", reason: "rejected" }, null);
      } else {
        lastViewerAttemptTime = deps.now();
      }
    }
  }

  // The legacy identity entry being written; `ready` waits for it.
  const legacyWrite: { current: Promise<void> | null } = { current: null };

  /**
   * Writes the identity entry a legacy install was missing, once its principal is known. One
   * write at a time: a second call joins the running one, then writes only what is still owed.
   */
  async function settleLegacy(): Promise<void> {
    // Checked before any await: two callers in the same turn must not both start a write.
    while (legacyWrite.current) await legacyWrite.current;
    if (state.kind !== "signed-in") return;
    const principal = state.principal;
    const write = legacyGh
      ? completeLegacyGh(principal)
      : legacyExplicit
        ? completeLegacyExplicit(principal)
        : null;
    if (!write) return;
    legacyWrite.current = write;
    try {
      await write;
    } finally {
      if (legacyWrite.current === write) legacyWrite.current = null;
    }
  }

  /** The state a legacy migration was decided in still holds: same principal, no transition since. */
  function migrationHolds(principal: Principal, gen: number): boolean {
    return (
      state.kind === "signed-in" &&
      isSamePrincipal(state.principal, principal) &&
      currentGeneration === gen
    );
  }

  /**
   * The shared settings moved on while a legacy migration waited for the lock (another process
   * signed out or chose another identity): nothing is written, the legacy mode ends, and the
   * account stops serving the identity, so its next check follows the settings as they are.
   */
  function dropStaleLegacy(principal: Principal, gen: number): void {
    legacyGh = false;
    legacyExplicit = null;
    if (!migrationHolds(principal, gen)) return;
    appCredential = null;
    transition({ kind: "signed-out", reason: "none" }, null);
  }

  /**
   * Records a legacy gh install's identity under the verified login, which names gh's account
   * too (both come from GitHub). Nothing is listed: `gh auth status` checks every token online,
   * and only an account-selection action (`ghAccounts`) asks for the list.
   */
  async function completeLegacyGh(principal: Principal): Promise<void> {
    const gen = currentGeneration;
    const holds = (): boolean => legacyGh && migrationHolds(principal, gen);
    if (!holds()) return;
    let ghAccount = principal.login;
    try {
      const written = await secretStore.exclusive(async (): Promise<boolean | "stale"> => {
        // The state may have moved while this waited for the lock.
        if (!holds()) return false;
        const saved = settingsStore.get();
        const active = activeIn(saved);
        if (
          sourceOf(saved.mode) !== "gh" ||
          (active !== null && (active.userId !== principal.userId || active.source !== "gh"))
        ) {
          return "stale";
        }
        const existing = saved.identities?.find((i) => i.userId === principal.userId);
        if (existing?.source === "gh" && existing.ghAccount !== undefined) {
          ghAccount = existing.ghAccount;
        }
        const { data } = upsertIdentity(saved, {
          userId: principal.userId,
          login: principal.login,
          ghAccount,
          source: "gh",
          confirmed: existing?.source === "gh" ? existing.confirmed : false,
          addedAt: new Date(deps.now()).toISOString(),
          ...(existing?.credentialAt !== undefined ? { credentialAt: existing.credentialAt } : {}),
        });
        settingsStore.set(setActive(data, principal.userId));
        rememberActive();
        return true;
      });
      if (written === "stale") {
        dropStaleLegacy(principal, gen);
        return;
      }
      if (!written) return;
      legacyGh = false;
    } catch (error) {
      // Stays in the legacy mode; the next TTL check tries again.
      console.error("purr: could not record the GitHub CLI identity:", error);
      return;
    }
  }

  async function completeLegacyExplicit(principal: Principal): Promise<void> {
    const pending = legacyExplicit;
    if (!pending || pending.userId !== principal.userId) return;
    const gen = currentGeneration;
    try {
      const outcome = await secretStore.exclusive(
        async (): Promise<"superseded" | "stale" | "done"> => {
          // The settings and state as they are now, not as they were when this was decided.
          if (legacyExplicit !== pending || !migrationHolds(principal, gen)) return "superseded";
          const saved = settingsToFollow();
          // Stays owed: nothing says the sign-in ended.
          if (saved === null) return "superseded";
          if (
            saved.mode === "signed-out" ||
            sourceOf(saved.mode) !== pending.source ||
            saved.activeUserId !== pending.userId
          ) {
            return "stale";
          }
          if (saved.identities?.some((i) => i.userId === principal.userId)) return "done";
          const { data } = upsertIdentity(saved, {
            userId: principal.userId,
            login: principal.login,
            source: pending.source,
            confirmed: true,
            addedAt: new Date(deps.now()).toISOString(),
          });
          settingsStore.set(setActive(data, principal.userId));
          rememberActive();
          return "done";
        },
      );
      if (outcome === "stale") {
        dropStaleLegacy(principal, gen);
        return;
      }
      if (outcome === "done" && legacyExplicit === pending) legacyExplicit = null;
    } catch (error) {
      console.error("purr: could not record the GitHub identity:", error);
    }
  }

  /**
   * The gh account names already looked up for an entry's spelling (`userId` and the name that
   * missed): gh is listed at most once per miss, never at boot.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: gh spellings already looked up
  const spellingsLookedUp = new Set<string>();

  /**
   * gh's own spelling of a stored gh identity's account, when its pinned read found no account
   * by the stored name: gh is listed once, the account matching the login case-insensitively
   * is taken, and its exact spelling is saved on the entry. Null when gh lists no other spelling.
   * A migration stores the login as the name; gh keeps the spelling it was signed in with.
   */
  async function respellGhAccount(entry: StoredIdentity, missed: string): Promise<string | null> {
    const memo = `${entry.userId}\n${missed}`;
    if (spellingsLookedUp.has(memo)) return null;
    spellingsLookedUp.add(memo);
    let name: string | undefined;
    try {
      const listed = await deps.listGhAccounts?.(profile.host);
      name = listed?.accounts.find(
        (a) => a.name !== missed && a.name.toLowerCase() === entry.login.toLowerCase(),
      )?.name;
    } catch {
      return null;
    }
    if (name === undefined) return null;
    const spelled = name;
    try {
      await secretStore.exclusive(async () => {
        const saved = settingsStore.get();
        const current = saved.identities?.find((i) => i.userId === entry.userId);
        if (current?.source !== "gh" || current.ghAccount !== missed) return;
        const next = { ...current, ghAccount: spelled };
        settingsStore.set(upsertIdentity(saved, next).data);
        // The loaded entry follows: a respelling is not another identity to reload.
        if (loadedFrom?.userId === entry.userId && loadedFrom.ghAccount === missed) {
          loadedFrom = { ...loadedFrom, ghAccount: spelled };
        }
      });
    } catch (error) {
      console.error("purr: could not record GitHub CLI's account name:", error);
    }
    return spelled;
  }

  /**
   * gh read for a stored gh identity: pinned to its account name. A name gh does not know is
   * looked up once in gh's list (`respellGhAccount`) and read again under gh's spelling; then,
   * as for any failed pinned read, one unpinned read, marked.
   */
  async function readGhEntry(entry: StoredIdentity): Promise<GhRead | null> {
    const ghAccount = entry.ghAccount ?? null;
    if (ghAccount === null) return await readGhPinned(null);
    const pinned = await deps.readGhToken(profile.host, ghAccount);
    if (pinned !== null) return { token: pinned, pinnedFallback: false };
    const spelled = await respellGhAccount(entry, ghAccount);
    if (spelled !== null) {
      const respelled = await deps.readGhToken(profile.host, spelled);
      if (respelled !== null) return { token: respelled, pinnedFallback: false };
    }
    const unpinned = await deps.readGhToken(profile.host, null);
    return unpinned === null ? null : { token: unpinned, pinnedFallback: true };
  }

  /** gh read for a pinned identity: when the pinned read fails, one unpinned read, marked. */
  async function readGhPinned(ghAccount: string | null): Promise<GhRead | null> {
    const pinned = await deps.readGhToken(profile.host, ghAccount);
    if (pinned !== null) return { token: pinned, pinnedFallback: false };
    if (ghAccount === null) return null;
    const unpinned = await deps.readGhToken(profile.host, null);
    return unpinned === null ? null : { token: unpinned, pinnedFallback: true };
  }

  /** Legacy (pre-identity) gh: follows gh's active account until the first verified principal. */
  async function handleLegacyGhToken(newToken: string | null): Promise<void> {
    appCredential = null;
    if (!newToken) {
      transition({ kind: "signed-out", reason: "none" }, null);
      return;
    }

    const fp = fingerprint(newToken);
    if (rejectedFingerprints.has(fp)) {
      lastRejectedToken = newToken;
      transition({ kind: "signed-out", reason: "rejected" }, null);
      return;
    }

    const known = deps.fingerprints.get(fp);
    if (known) {
      transition({ kind: "signed-in", source: "gh", principal: known }, newToken);
      await settleLegacy();
      return;
    }

    // Unknown token: transition to unverified and emit onChange(next: null) if was signed in (M1)
    transition({ kind: "unverified", source: "gh" }, newToken);
    startVerification("gh", newToken, currentGeneration, fp, null);
  }

  /** A gh read for the active, pinned gh identity. */
  async function handleGhRead(
    read: GhRead | null,
    entry: StoredIdentity,
    opts?: { boot?: boolean },
  ): Promise<void> {
    if (read === null) {
      if (state.kind === "signed-out" && state.reason === "none") return;
      transition({ kind: "signed-out", reason: "none" }, null, opts);
      return;
    }
    const { token } = read;
    if (token === currentToken) return;
    if (state.kind === "signed-out" && state.reason === "mismatch" && token === mismatchToken) {
      return;
    }
    const fp = fingerprint(token);
    if (rejectedFingerprints.has(fp)) {
      const currentRejected =
        currentToken !== null && rejectedFingerprints.has(fingerprint(currentToken));
      if (state.kind === "signed-in" && !currentRejected) return; // the current token stays
      if (
        state.kind === "signed-out" &&
        state.reason === "rejected" &&
        lastRejectedToken === token
      ) {
        return;
      }
      lastRejectedToken = token;
      transition({ kind: "signed-out", reason: "rejected" }, null, opts);
      return;
    }
    const known = deps.fingerprints.get(fp);
    // Signed in, a token must answer for the served principal; otherwise for the entry.
    const expected = state.kind === "signed-in" ? state.principal.userId : entry.userId;
    if (known) {
      if (known.userId !== expected) {
        signOutMismatch(expected, known, token, opts);
        return;
      }
      if (state.kind === "signed-in") {
        dropCandidate();
        currentToken = token; // rotation to a token already known for this user
        return;
      }
      transition({ kind: "signed-in", source: "gh", principal: known }, token, opts);
      return;
    }
    if (state.kind === "signed-in") {
      startCandidate(token, state.principal.userId);
      return;
    }
    if (read.pinnedFallback) {
      // gh's active account, not the pinned one: nothing is served with it until GitHub
      // confirms it is this identity's user. Signed out meanwhile; leases wait for it.
      if (state.kind !== "signed-out") {
        transition({ kind: "signed-out", reason: "none" }, null, opts);
      }
      startCandidate(token, entry.userId, { boot: opts?.boot === true });
      return;
    }
    transition({ kind: "unverified", source: "gh" }, token, { ...opts, userId: entry.userId });
    startVerification("gh", token, currentGeneration, fp, entry.userId);
  }

  /**
   * Where `userId`'s stored sign-in, last replaced at `credentialAt`, stands in the settings on
   * disk now, whichever identity is active.
   */
  function entryNow(userId: string, credentialAt: string | undefined): EntryNow {
    const { kind, data } = settingsStore.read();
    if (kind !== "ok") return "unknown";
    const entry = data.identities?.find((i) => i.userId === userId);
    if (entry) {
      return entry.source === "app" && entry.credentialAt === credentialAt ? "same" : "replaced";
    }
    // A sign-in from before identities, not recorded as one yet: the settings name its user alone.
    return sourceOf(data.mode) === "app" && data.activeUserId === userId ? "same" : "gone";
  }

  function makeAppCredential(
    { userId, credentialAt }: StoredSignIn,
    initial: AppCredential,
  ): AppCredentialHandle {
    const credential = createAppCredential({
      key: credentialName(profile.host, userId),
      initial,
      store: secretStore,
      profile,
      now: deps.now,
      fetch: customFetch,
      clientId: deps.clientId,
      entryNow: () => entryNow(userId, credentialAt),
      credentialAt,
    });
    const handle: AppCredentialHandle = { ...credential, userId, credentialAt };
    credentials.add(handle);
    return handle;
  }

  /**
   * No stored credential to load. Active mode keeps its boot-style transition everywhere; a
   * pinned reload outside boot is a real transition, skipped when already signed out.
   */
  function signOutNoCredential(boot: boolean): void {
    if (serve === "active" || boot) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }
    if (state.kind === "signed-out" && state.reason === "none") return;
    transition({ kind: "signed-out", reason: "none" }, null);
  }

  const loadStoredAppCredential = (opts?: { boot?: boolean }): Promise<void> =>
    whileLoading(() => serveStoredCredential(opts));

  async function serveStoredCredential(opts?: { boot?: boolean }): Promise<void> {
    const boot = opts?.boot === true;
    const saved = served(settingsStore.get());
    const source = saved.source;
    if ((source !== "app" && source !== "token") || !saved.userId) {
      signOutNoCredential(boot);
      return;
    }
    const expected = saved.userId;
    let credential: AppCredentialHandle | null = null;
    let token: string | null;
    try {
      if (source === "app") {
        credential = await credentialOf({
          userId: expected,
          credentialAt: saved.entry?.credentialAt,
        });
        token = credential?.current() ?? null;
      } else {
        token = await secretStore.get(credentialName(profile.host, expected));
      }
    } catch (err) {
      if (err instanceof CredentialNeedsSignIn) {
        rememberLoaded(saved.entry);
        transition(signedOutAfter(err), null, { boot });
        return;
      }
      // Refused: retryable (Try again), and the entry is not loaded, so a later lease reads it
      // again. Already refused (a Try again refused too): the state stays as it was.
      const keychain: AccountState = { kind: "signed-out", reason: "keychain", error: copy };
      if (boot) transition(keychain, null, { boot: true });
      else if (state.kind !== "signed-out" || state.reason !== "keychain") {
        transition(keychain, null);
      }
      return;
    }
    rememberLoaded(saved.entry);
    if (!token) {
      signOutNoCredential(boot);
      return;
    }

    if (credential !== null) {
      appCredential = credential;
      transition({ kind: "unverified", source }, token, { boot, userId: expected });
      // A refresh already under way is `lease`'s to wait for: this runs in the step queue.
      if (!credential.refreshing()) {
        try {
          await checkAndRefreshExpiry();
          if (state.kind === "signed-out") return;
          token = currentToken!;
        } catch {
          return;
        }
      }
    }

    const fp = fingerprint(token);
    const known = deps.fingerprints.get(fp);
    if (known) {
      if (known.userId !== expected) {
        signOutMismatch(expected, known, token, { boot });
        return;
      }
      transition({ kind: "signed-in", source, principal: known }, token, { boot });
      return;
    }

    transition({ kind: "unverified", source }, token, { boot, userId: expected });
    startVerification(source, token, currentGeneration, fp, expected);
  }

  /** The Try again in progress and the revision it was asked for (a double click joins it). */
  let retryInFlight: { revision: string; promise: Promise<void> } | null = null;

  /**
   * Try again. Concurrent calls for the same revision share one run, so they make one keychain
   * attempt (the step queue would otherwise run the second after the first, prompting again);
   * a call after that run settled makes a new one.
   */
  function retryKeychain(): Promise<void> {
    const revision = `${accountKey}.${currentGeneration}`;
    if (retryInFlight?.revision === revision) return retryInFlight.promise;
    const promise = runRetryKeychain().finally(() => {
      if (retryInFlight?.promise === promise) retryInFlight = null;
    });
    retryInFlight = { revision, promise };
    return promise;
  }

  async function runRetryKeychain(): Promise<void> {
    await ready;
    await enqueueStep(async () => {
      if (state.kind === "signed-out" && state.reason === "keychain") {
        secretStore.allowAgain();
        await loadStoredAppCredential();
        // A refused read leaves the state as it was (no transition).
        refusedAgain = state.kind === "signed-out" && state.reason === "keychain";
        await settleLegacy();
        return;
      }
      if (state.kind === "signed-in" && appCredential?.unsaved()) {
        const credential = appCredential;
        // Clears the refusal latch right before its own attempt (after any attempt in flight).
        await credential.retrySave({ force: true });
        refusedAgain = appCredential === credential && credential.unsaved();
        return;
      }
    });
    try {
      await awaitInFlightVerification();
    } catch {
      // Verification failure is non-fatal for retry
    }
  }

  async function runInitialLoad(): Promise<void> {
    if (serve === "active") {
      // Once per process, before the first credential read: move an older purr's per-identity
      // keychain items into the vault. A failure latches the keychain state; Try again re-runs it.
      try {
        await secretStore.migrateLegacy?.(() =>
          legacyCredentialNames(profile.host, settingsStore.get()),
        );
      } catch (err: unknown) {
        console.error(
          `purr: credential vault migration failed (${err instanceof Error ? err.name : typeof err})`,
        );
      }
    }
    lastReadTime = deps.now();
    const saved = settingsStore.get();
    const entry = served(saved).entry;
    legacyGh = serve === "active" && isLegacyGhMode(saved, hasPriorState);

    if (entry) {
      // Settings with identities: load the served identity's credential.
      if (entry.source === "gh") {
        rememberLoaded(entry);
        await handleGhRead(await readGhEntry(entry), entry, { boot: true });
      } else {
        await loadStoredAppCredential({ boot: true });
      }
      return;
    }
    if (serve !== "active") {
      // A pinned identity that is not stored: signed out until its entry appears.
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }

    const source = sourceOf(saved.mode);
    if (saved.mode === "signed-out" || source === null) {
      transition({ kind: "signed-out", reason: "user" }, null, { boot: true });
      return;
    }

    if (source === "app" || source === "token") {
      // Legacy explicit sign-in: confirmed, and recorded as an identity once its user is known.
      if (saved.activeUserId) legacyExplicit = { source, userId: saved.activeUserId };
      await loadStoredAppCredential({ boot: true });
      await settleLegacy();
      return;
    }

    if (!legacyGh) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }
    const token = await deps.readGhToken(profile.host, null);
    if (!token) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }

    const fp = fingerprint(token);
    const known = deps.fingerprints.get(fp);
    if (known) {
      transition({ kind: "signed-in", source: "gh", principal: known }, token, { boot: true });
      await settleLegacy();
      return;
    }

    transition({ kind: "unverified", source: "gh" }, token, { boot: true });
    startVerification("gh", token, currentGeneration, fp, null);
  }

  /**
   * The settings to follow a change made elsewhere from. Null while they can't be read and the
   * sign-in served may not be left for that: this account may hold the only copy of its pair (a
   * refresh is under way, or its save failed), or a switch made here is loading, during which
   * nothing would be loaded in its place. It stays until the settings can say whether it still
   * stands.
   */
  function settingsToFollow(): AccountSettingsData | null {
    const { kind, data } = settingsStore.read();
    if (kind === "ok") return data;
    return switchesLoading > 0 || appCredential?.mayHoldOnlyCopy() ? null : data;
  }

  /**
   * The app credentials in use here, one for a sign-in at most that has a pair: the one served,
   * those a switch is loading, and those the vault may be behind. One can be left while its
   * refresh runs (a switch to another identity, or a switch that failed), and nothing else would
   * save its pair then.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: this account's app credentials in use
  const credentials = new Set<AppCredentialHandle>();
  /** How many switches are loading: a credential one of them made is not served yet. */
  let switchesLoading = 0;

  async function whileLoading<T>(run: () => Promise<T>): Promise<T> {
    // A credential no longer served is not used again: its last failure would count for this try.
    dropUnused();
    switchesLoading++;
    try {
      return await run();
    } finally {
      switchesLoading--;
    }
  }

  function dropUnused(): void {
    if (switchesLoading > 0) return;
    for (const credential of credentials) {
      if (credential !== appCredential && !credential.outdatesVault()) {
        credentials.delete(credential);
      }
    }
  }

  /** Tries again to save the pairs of credentials this account no longer serves. */
  function saveLeftCredentials(): void {
    dropUnused();
    for (const credential of credentials) {
      if (credential !== appCredential) void credential.retrySave();
    }
  }

  const credentialsFor = (signIn: StoredSignIn): AppCredentialHandle[] =>
    [...credentials].filter(
      (c) => c.userId === signIn.userId && c.credentialAt === signIn.credentialAt,
    );

  /** The credential in use for `signIn` that has a pair, or has just lost it. */
  function credentialInUse(signIn: StoredSignIn): AppCredentialHandle | null {
    return credentialsFor(signIn).find((c) => c.mayHoldOnlyCopy() || c.ended() === null) ?? null;
  }

  /**
   * The credential that serves the app sign-in `signIn`, however its user becomes active: the one
   * in use, with the vault's pair when another process stored a newer one, else a new one with the
   * vault's; null when the vault has none. While the vault may be behind the one in use, it is
   * not asked. Rejects with `CredentialNeedsSignIn` when the vault's is used up. The one returned
   * may have a refresh under way, or have just ended; this waits for neither, and holds no lock.
   */
  async function credentialOf(signIn: StoredSignIn): Promise<AppCredentialHandle | null> {
    const before = credentialInUse(signIn);
    if (before?.mayHoldOnlyCopy()) return before;
    const held = before?.current();
    const raw = await secretStore.get(credentialName(profile.host, signIn.userId));
    // Made, or refreshed, since the vault was asked: what was read may be older.
    const now = credentialInUse(signIn);
    if (now && (now !== before || now.mayHoldOnlyCopy() || now.current() !== held)) return now;
    if (!raw) return null;
    const stored = parseStoredCredential(raw);
    if (now) {
      now.follow(stored);
      return now;
    }
    for (const credential of credentialsFor(signIn)) {
      const ended = credential.endOf(stored);
      if (ended) throw ended;
    }
    return makeAppCredential(signIn, stored);
  }

  async function runTtlCheck(): Promise<void> {
    const saved = settingsToFollow();
    if (saved === null) return;
    if (changedElsewhere(saved)) {
      const hasFollowed = await followElsewhere(saved);
      if (!hasFollowed && state.kind === "signed-out") throw new AccountChangedError();
      return;
    }
    const entry = legacyGh ? null : served(saved).entry;
    if (!legacyGh && entry?.source !== "gh") {
      return;
    }
    if (deps.now() - lastReadTime < ttlMs) {
      return;
    }
    lastReadTime = deps.now();

    if (entry) {
      await handleGhRead(await readGhEntry(entry), entry);
      return;
    }

    // Legacy gh mode, not migrated yet: gh's active account, unpinned.
    if (state.kind === "signed-in") await settleLegacy();
    if (!legacyGh) return;
    const newToken = await deps.readGhToken(profile.host, null);
    if (newToken === currentToken && currentToken !== null) {
      return;
    }
    if (newToken === null && state.kind === "signed-out" && state.reason === "none") {
      return;
    }
    // Short-circuit applies only when already signed-out(rejected) with that same rejected token
    if (
      state.kind === "signed-out" &&
      state.reason === "rejected" &&
      lastRejectedToken === newToken
    ) {
      return;
    }
    await handleLegacyGhToken(newToken);
  }

  async function runRetryCheck(): Promise<void> {
    const c = candidate;
    if (c && c.flight === null && c.gen === currentGeneration && deps.now() >= c.retryAt) {
      launchCandidate(c);
    }
    if (state.kind !== "unverified" || !currentToken) {
      return;
    }
    if (lastViewerAttemptTime !== 0 && deps.now() - lastViewerAttemptTime < 5_000) {
      return;
    }
    if (inFlightVerification !== null) {
      return;
    }
    startVerification(
      state.source,
      currentToken,
      currentGeneration,
      fingerprint(currentToken),
      servedUserId,
    );
  }

  async function recheckViewer(token: string, gen: number): Promise<void> {
    const candidateLease = makeLease("candidate", token, null, gen);
    try {
      await deps.fetchViewer(candidateLease);
      if (currentToken !== token || currentGeneration !== gen) {
        return;
      }
      if (refreshedThenRefusedToken === token) {
        refreshedThenRefusedToken = null;
      }
    } catch (err: unknown) {
      if (currentToken !== token || currentGeneration !== gen) {
        return;
      }
      if (refreshedThenRefusedToken === token) {
        refreshedThenRefusedToken = null;
      }
      if (isUnauthorized(err)) {
        clearAndSignOutRejected(signInCopy("refused"));
      }
    }
  }

  /** The state after a credential lost its pair. */
  const signedOutAfter = ({ reason }: CredentialNeedsSignIn): AccountState =>
    reason === "elsewhere"
      ? { kind: "signed-out", reason: "none" }
      : { kind: "signed-out", reason: "rejected", error: signInCopy(reason) };

  function clearAndSignOutRejected(error?: string): void {
    appCredential = null;
    transition(
      {
        kind: "signed-out",
        reason: "rejected",
        ...(error !== undefined ? { error } : {}),
      },
      null,
    );
  }

  /**
   * This account's own refresh of its held pair while it runs, from the refresh request until
   * its answer is published or adopted. The credential holds the new pair before its save and
   * publication finish; a lease arriving then waits for `settled` instead of reading that pair
   * as one adopted from storage. `settled` resolves however the refresh ends.
   */
  interface OwnRefresh {
    readonly credential: AppCredentialHandle;
    readonly gen: number;
    readonly settled: Promise<void>;
  }

  let ownRefresh: OwnRefresh | null = null;

  /** Waits for this account's own refresh of `credential` in `gen`, if one is running. */
  async function ownRefreshSettled(credential: AppCredentialHandle, gen: number): Promise<void> {
    const running = ownRefresh;
    if (running && running.credential === credential && running.gen === gen) {
      await running.settled;
    }
  }

  async function refreshAppToken(opts?: { early?: boolean }): Promise<boolean> {
    const credential = appCredential;
    if (!credential?.canRefresh()) return false;
    const gen = currentGeneration;
    const settled = Promise.withResolvers<void>();
    const op: OwnRefresh = { credential, gen, settled: settled.promise };
    ownRefresh = op;
    try {
      return await runAppRefresh(credential, gen, opts);
    } finally {
      if (ownRefresh === op) ownRefresh = null;
      settled.resolve();
    }
  }

  /**
   * A refresh that began in an earlier generation, before a switch back to its user or before
   * their first check ended, publishes nothing by itself: this generation joins it, so its
   * answer or refusal counts as soon as it is there.
   */
  function joinRefreshUnderWay(): void {
    if (!appCredential?.refreshing()) return;
    if (ownRefresh?.credential === appCredential && ownRefresh.gen === currentGeneration) return;
    void refreshAppToken({ early: true }).catch(() => {});
  }

  async function runAppRefresh(
    credential: AppCredentialHandle,
    gen: number,
    opts?: { early?: boolean },
  ): Promise<boolean> {
    // Only a pair already published as this user's is trusted after its own refresh; a held
    // pair still awaiting its adoption check is checked after the refresh too.
    const heldPublished = !appTokenChanged(credential);
    let outcome: RefreshOutcome;
    try {
      outcome = await credential.refresh();
    } catch (err) {
      if (appCredential !== credential || currentGeneration !== gen) {
        return false;
      }
      if (err instanceof SecretStoreError) {
        if (opts?.early) {
          throw err;
        }
        appCredential = null;
        transition({ kind: "signed-out", reason: "keychain", error: copy }, null);
        return false;
      }
      if (err instanceof CredentialNeedsSignIn) {
        transition(signedOutAfter(err), null);
        return false;
      }
      if (err instanceof RefreshTransientError) {
        deps.onRefreshNetworkError?.(err);
      }
      throw err;
    }
    if (appCredential !== credential || currentGeneration !== gen) {
      return false;
    }
    if (outcome === "refreshed" && heldPublished) {
      publishOwnRefresh(credential);
      return true;
    }
    return await adoptAppToken(credential, gen);
  }

  /**
   * Publishes the answer to this account's own refresh of the pair it held: the same grant,
   * so the same user, with no viewer request. A pair read from storage is adopted instead.
   */
  function publishOwnRefresh(credential: AppCredentialHandle): void {
    if (state.kind !== "signed-in") {
      setUnverifiedToken(credential.current());
      return;
    }
    currentToken = credential.current();
    try {
      deps.fingerprints.set(fingerprint(currentToken), state.principal);
    } catch {
      // A fingerprint that could not be saved only costs a viewer check at the next boot.
    }
  }

  /** The app credential holds a token this account has not published yet, or none any more. */
  function appTokenChanged(credential: AppCredentialHandle): boolean {
    return credential.ended() !== null || credential.current() !== currentToken;
  }

  /**
   * Publishes the app credential's token as the current one. A changed token while signed in
   * (a refresh's answer, or a pair another process stored) must answer for the signed-in user
   * first, checked as any stored credential is; another user's signs out with `mismatch`.
   * Before sign-in the verification that follows checks it. False when nothing was published;
   * throws when GitHub could not answer, leaving the current token in place.
   */
  /**
   * The app token being verified for adoption. Concurrent callers share one check; a check
   * GitHub could not answer waits until `retryAt` and meanwhile rethrows `error`. Kept apart
   * from `candidate`: an app token's definite refusal also clears its stored credential.
   */
  interface Adoption {
    readonly credential: AppCredentialHandle;
    readonly token: string;
    readonly gen: number;
    readonly base: string | null;
    flight: Promise<boolean> | null;
    retryAt: number;
    error: unknown;
  }

  let adoption: Adoption | null = null;

  async function adoptAppToken(credential: AppCredentialHandle, gen: number): Promise<boolean> {
    if (appCredential !== credential || currentGeneration !== gen) return false;
    let next: string;
    try {
      next = credential.current();
    } catch {
      return false;
    }
    if (next === currentToken) return true;
    if (state.kind !== "signed-in") {
      setUnverifiedToken(next);
      return true;
    }
    const a = adoption;
    if (
      a &&
      a.credential === credential &&
      a.token === next &&
      a.gen === gen &&
      a.base === currentToken
    ) {
      if (a.flight) return await a.flight;
      if (deps.now() < a.retryAt) throw a.error;
    }
    const c: Adoption = {
      credential,
      token: next,
      gen,
      base: currentToken,
      flight: null,
      retryAt: 0,
      error: null,
    };
    adoption = c;
    c.flight = verifyAdoption(credential, gen, next);
    try {
      const adopted = await c.flight;
      if (adoption === c) adoption = null;
      return adopted;
    } catch (err) {
      // GitHub could not answer: later callers wait out the backoff instead of asking again.
      c.retryAt = deps.now() + 5_000;
      c.error = err;
      throw err;
    } finally {
      c.flight = null;
    }
  }

  async function verifyAdoption(
    credential: AppCredentialHandle,
    gen: number,
    next: string,
  ): Promise<boolean> {
    if (state.kind !== "signed-in") return false;
    const base = currentToken;
    const holds = (): boolean =>
      appCredential === credential &&
      currentGeneration === gen &&
      currentToken === base &&
      state.kind === "signed-in";
    try {
      await verifyCredential(state.principal, next);
    } catch (err) {
      if (!holds()) return false;
      if (err instanceof IdentityMismatchError) {
        appCredential = null;
        transition({ kind: "signed-out", reason: "mismatch", error: err.message }, null);
        return false;
      }
      if (isUnauthorized(err)) {
        clearAndSignOutRejected(signInCopy("refused"));
        return false;
      }
      throw err;
    }
    if (!holds()) return false;
    currentToken = next; // rotation: same user, no transition
    return true;
  }

  /**
   * For a lease that waited for something: no expired token is served. A new pair that a refresh
   * still has to save and publish is waited for, one that nobody published is adopted, and an
   * expired pair is refreshed. Rejects when GitHub can't answer.
   */
  async function publishedPair(): Promise<void> {
    if (appCredential && appTokenChanged(appCredential)) {
      await ownRefreshSettled(appCredential, currentGeneration);
    }
    if (
      appCredential &&
      appTokenChanged(appCredential) &&
      currentToken !== null &&
      appCredential.tokenExpired(currentToken)
    ) {
      await adoptAppToken(appCredential, currentGeneration);
    }
    if (appCredential?.expired()) await refreshAppToken();
  }

  async function checkAndRefreshExpiry(): Promise<void> {
    if (appCredential?.expired()) {
      await refreshAppToken();
    } else if (appCredential?.expiresSoon()) {
      void refreshAppToken({ early: true }).catch(() => {});
    }
  }

  function rejectCurrent(): void {
    if (currentToken) {
      rejectedFingerprints.add(fingerprint(currentToken));
      lastRejectedToken = currentToken;
    }
    transition({ kind: "signed-out", reason: "rejected" }, null);
  }

  async function runReportUnauthorized(
    lease: Lease,
    sentFingerprint: string | null,
    opts?: { allowRefresh?: boolean },
  ): Promise<boolean> {
    if (!isCurrent(lease)) return false;
    const saved = settingsToFollow();
    if (saved === null) return false;
    if (changedElsewhere(saved)) {
      // A 401 for the identity another process replaced: follow the change, never retry.
      await followElsewhere(saved);
      return false;
    }
    if (served(saved).source === "app") {
      if (
        sentFingerprint !== null &&
        currentToken !== null &&
        sentFingerprint !== fingerprint(currentToken)
      ) {
        return true;
      }

      if (currentToken !== null && refreshedThenRefusedToken === currentToken) {
        return false;
      }

      if (opts?.allowRefresh === false) {
        if (currentToken !== null) {
          refreshedThenRefusedToken = currentToken;
          void recheckViewer(currentToken, currentGeneration);
        }
        return false;
      }

      if (!appCredential?.canRefresh()) {
        if (currentToken) {
          rejectedFingerprints.add(fingerprint(currentToken));
          lastRejectedToken = currentToken;
        }
        clearAndSignOutRejected();
        return false;
      }

      return await refreshAppToken();
    }

    if (legacyGh) {
      lastReadTime = deps.now();
      const newToken = await deps.readGhToken(profile.host, null);
      if (!isCurrent(lease)) return false;
      if (newToken === currentToken) {
        rejectCurrent();
        return false;
      }
      await handleLegacyGhToken(newToken);
      return false; // gh mode never retries requests
    }

    const entry = activeEntry();
    if (entry?.source !== "gh") {
      rejectCurrent();
      return false;
    }

    // A 401 for a token that is no longer current (it rotated) says nothing about this one.
    if (currentToken === null || sentFingerprint !== fingerprint(currentToken)) {
      return false;
    }
    if (candidate?.flight) {
      await awaitCandidate();
      return false;
    }
    // This token was refused; it stays only until a verified rotation replaces it.
    rejectedFingerprints.add(fingerprint(currentToken));
    lastReadTime = deps.now();
    const read = await readGhEntry(entry);
    if (!isCurrent(lease)) return false;
    if (read !== null && read.token === currentToken) {
      rejectCurrent();
      return false;
    }
    await handleGhRead(read, entry);
    await awaitCandidate();
    return false; // gh mode never retries requests
  }

  function currentState(): AccountState {
    return state;
  }

  const ready = (async () => {
    await Promise.resolve();
    await enqueueStep(async () => {
      await runInitialLoad();
    });
    try {
      await awaitInFlightVerification();
    } catch {
      // Boot verification failure is non-fatal for ready
    }
    // An unknown fallback token is checked before the first state is served (bounded).
    await awaitCandidate();
    // A verified legacy install records its identity entry before ready resolves.
    while (legacyWrite.current) await legacyWrite.current;
    booted = true;
  })();

  const isCurrent = (lease: Lease): boolean => {
    if (lease.kind !== "current") {
      return false;
    }
    if (lease.accountKey !== accountKey) {
      return false;
    }
    if (state.kind === "signed-out") {
      return false;
    }
    return lease.generation === currentGeneration;
  };

  async function verifyThen(
    source: Source,
    token: string,
    candidateGen: number,
    persist: (principal: Principal, token: string) => Promise<void> | void,
    changeErrorMessage: string,
    expectedGeneration?: number,
    signal?: AbortSignal,
  ): Promise<Principal> {
    if (signal?.aborted) {
      throw new AccountChangedError(changeErrorMessage);
    }
    const candidateLease = makeLease("candidate", token, null, candidateGen);

    const viewer = await deps.fetchViewer(candidateLease);
    const principal: Principal = {
      host: profile.host,
      userId: viewer.id,
      login: viewer.login,
    };

    return await enqueueStep(async () => {
      if (signal?.aborted || currentGeneration !== (expectedGeneration ?? candidateGen)) {
        throw new AccountChangedError(changeErrorMessage);
      }

      await persist(principal, token);

      try {
        deps.fingerprints.set(fingerprint(token), principal);
      } catch {
        // ignore
      }
      return principal;
    });
  }

  /** Identity operations belong to the default account; a pinned one changes nothing. */
  function refuseIfPinned(): void {
    if (serve !== "active") throw new PinnedAccountError();
  }

  /** A fresh `credentialAt`: unique even for two sign-ins in one millisecond. */
  function newCredentialAt(): string {
    return `${new Date(deps.now()).toISOString()}-${randomUUID()}`;
  }

  /**
   * Deletes `userId`'s keychain entry under the credential lock, only while `owned` holds for
   * its stored identity (undefined: not stored): a credential another process saved since this
   * one removed or replaced it is newer, and stays.
   */
  async function deleteKeyBestEffort(
    userId: string,
    owned: (entry: StoredIdentity | undefined) => boolean,
  ): Promise<void> {
    try {
      await secretStore.exclusive(async () => {
        const entry = settingsStore.get().identities?.find((i) => i.userId === userId);
        if (!owned(entry)) return;
        await secretStore.delete(credentialName(profile.host, userId));
      });
    } catch {
      // best effort deletion
    }
  }

  async function activate(
    source: "app" | "token",
    tokenOrCredential: string | AppCredential,
    opts?: { expectedGeneration?: number; signal?: AbortSignal },
  ): Promise<{ principal: Principal; replaced: StoredIdentity | null }> {
    refuseIfPinned();
    secretStore.allowAgain();
    await ready;
    const credential: AppCredential =
      typeof tokenOrCredential === "string"
        ? { accessToken: tokenOrCredential }
        : tokenOrCredential;
    const token = credential.accessToken;
    const candidateGen = currentGeneration;
    const targetGen = opts?.expectedGeneration ?? candidateGen;
    const signal = opts?.signal;
    const out: { replaced: StoredIdentity | null } = { replaced: null };
    const activated = await verifyThen(
      source,
      token,
      candidateGen,
      async (principal) => {
        const keyName = credentialName(profile.host, principal.userId);
        await secretStore.exclusive(async () => {
          // Snapshot the previous credential before writing; if read fails, fail activation before any write
          const previousSecret = await secretStore.get(keyName);

          const undo = async (): Promise<void> => {
            if (previousSecret !== null) {
              try {
                await secretStore.set(keyName, previousSecret);
              } catch {
                // best effort restore
              }
            } else {
              try {
                await secretStore.delete(keyName);
              } catch {
                // best effort deletion
              }
            }
          };

          const serialized = source === "app" ? serializeCredential(credential) : token;
          // Keychain I/O runs inside enqueueStep on purpose: a stale activation must store nothing.
          await secretStore.set(keyName, serialized);

          // Commit point: check signal + generation, write settings (synchronous), transition (synchronous)
          // with NO await between them so cancellation cannot be scheduled between persistence and commit.
          if (signal?.aborted || currentGeneration !== targetGen) {
            await undo();
            throw new AccountChangedError("Account changed during activation");
          }
          const credentialAt = newCredentialAt();
          try {
            const upserted = upsertIdentity(settingsStore.get(), {
              userId: principal.userId,
              login: principal.login,
              source,
              confirmed: true,
              addedAt: new Date(deps.now()).toISOString(),
              credentialAt,
            });
            settingsStore.set(setActive(upserted.data, principal.userId));
            out.replaced = upserted.replaced;
            rememberActive();
          } catch (settingsErr) {
            await undo();
            throw settingsErr;
          }
          legacyGh = false;
          legacyExplicit = null;
          appCredential =
            source === "app"
              ? makeAppCredential({ userId: principal.userId, credentialAt }, credential)
              : null;
          transition({ kind: "signed-in", source, principal }, token);
        });
      },
      "Account changed during activation",
      opts?.expectedGeneration,
      opts?.signal,
    );
    return { principal: activated, replaced: out.replaced };
  }

  async function useGh(
    ghAccount: string | null,
  ): Promise<{ principal: Principal; replaced: StoredIdentity | null }> {
    refuseIfPinned();
    await ready;
    const candidateGen = currentGeneration;
    const read = await readGhPinned(ghAccount);
    if (!read) {
      throw new SignedOutError(
        ghAccount === null
          ? `Not signed in to GitHub CLI for host ${profile.host}`
          : `GitHub CLI has no sign-in for ${ghAccount} on ${profile.host}`,
      );
    }

    const out: { replaced: StoredIdentity | null } = { replaced: null };
    const credentialAt = newCredentialAt();
    const chosen = await verifyThen(
      "gh",
      read.token,
      candidateGen,
      async (principal, token) => {
        if (ghAccount !== null && principal.login.toLowerCase() !== ghAccount.toLowerCase()) {
          throw new IdentityMismatchError(ghAccount, principal.login);
        }
        await secretStore.exclusive(async () => {
          const upserted = upsertIdentity(settingsStore.get(), {
            userId: principal.userId,
            login: principal.login,
            ghAccount: ghAccount ?? principal.login,
            source: "gh",
            confirmed: true,
            addedAt: new Date(deps.now()).toISOString(),
            credentialAt,
          });
          settingsStore.set(setActive(upserted.data, principal.userId));
          out.replaced = upserted.replaced;
          rememberActive();
        });
        legacyGh = false;
        legacyExplicit = null;
        appCredential = null;
        transition({ kind: "signed-in", source: "gh", principal }, token);
      },
      "Account changed during useGh",
    );
    if (out.replaced !== null && out.replaced.source !== "gh") {
      // gh now serves this user; purr's own copy of the old credential is no longer used,
      // unless a sign-in elsewhere has stored a newer one since.
      await deleteKeyBestEffort(
        chosen.userId,
        (e) => e?.source === "gh" && e.credentialAt === credentialAt,
      );
    }
    return { principal: chosen, replaced: out.replaced };
  }

  type Loaded = {
    token: string;
    credential: AppCredentialHandle | null;
    /** An unpinned gh read: the token may belong to another user. */
    fallback: boolean;
    /** An expired app credential whose refresh failed in a way that passes by itself. */
    stale: boolean;
  };

  /** A refresh that failed without saying anything about the sign-in: a later try can work. */
  const refreshCanWorkLater = (err: unknown): boolean =>
    err instanceof RefreshTransientError ||
    err instanceof SettingsUnreadableError ||
    err instanceof CredentialLockBusyError;

  /**
   * Reads an identity's credential without touching the active one. With `allowStale`, an
   * expired app credential whose refresh can work later (GitHub or the settings can't be
   * reached, or another process holds a lock) is returned `stale`.
   */
  async function loadCredential(
    entry: StoredIdentity,
    opts?: { allowStale?: boolean },
  ): Promise<Loaded> {
    if (entry.source === "gh") {
      const read = await readGhEntry(entry);
      if (!read) {
        throw new SignedOutError(
          `GitHub CLI has no sign-in for ${entry.ghAccount ?? entry.login} on ${profile.host}`,
        );
      }
      return { token: read.token, credential: null, fallback: read.pinnedFallback, stale: false };
    }
    const missing = `purr has no saved sign-in for @${entry.login}`;
    if (entry.source === "token") {
      const token = await secretStore.get(credentialName(profile.host, entry.userId));
      if (!token) throw new SignedOutError(missing);
      return { token, credential: null, fallback: false, stale: false };
    }
    // Saved before it is used, when it can be. Waits only on this credential's own refresh and
    // save, outside the step queue, which other requests need.
    await credentialInUse(entry)?.retrySave({ force: true });
    const credential = await credentialOf(entry);
    if (!credential) throw new SignedOutError(missing);
    if (credential.expired()) {
      try {
        const refreshed = credential.refresh();
        // The user may be the one served here still: this account then publishes the answer too.
        joinRefreshUnderWay();
        await refreshed;
      } catch (err) {
        if (!opts?.allowStale || !refreshCanWorkLater(err)) throw err;
        return { token: credential.current(), credential, fallback: false, stale: true };
      }
    }
    return { token: credential.current(), credential, fallback: false, stale: false };
  }

  /** Confirms a credential answers for `entry`'s user: by a known fingerprint, else the viewer. */
  async function verifyCredential(
    entry: Pick<StoredIdentity, "userId" | "login">,
    token: string,
  ): Promise<Principal> {
    const fp = fingerprint(token);
    if (rejectedFingerprints.has(fp)) throw new CredentialRejectedError();
    const known = deps.fingerprints.get(fp);
    if (known) {
      if (known.userId !== entry.userId) throw new IdentityMismatchError(entry.login, known.login);
      return known;
    }
    let viewer: Viewer;
    try {
      viewer = await deps.fetchViewer(makeLease("candidate", token, null, currentGeneration));
    } catch (err) {
      if (isUnauthorized(err)) rejectedFingerprints.add(fp);
      throw err;
    }
    const principal: Principal = { host: profile.host, userId: viewer.id, login: viewer.login };
    try {
      deps.fingerprints.set(fp, principal);
    } catch {
      // ignore
    }
    if (principal.userId !== entry.userId) {
      throw new IdentityMismatchError(entry.login, principal.login);
    }
    return principal;
  }

  /**
   * Still signed in as `observed.userId` in `observed.generation`, and the principal or the
   * stored entry names another login. The stored entry alone differs after a fresh
   * verification: the principal is built from GitHub's answer, the entry keeps the old login.
   */
  function renameApplies(observed: LoginObservation): boolean {
    if (
      state.kind !== "signed-in" ||
      currentGeneration !== observed.generation ||
      state.principal.userId !== observed.userId
    ) {
      return false;
    }
    if (state.principal.login !== observed.login) return true;
    const entry = settingsStore.get().identities?.find((i) => i.userId === observed.userId);
    return entry !== undefined && entry.login !== observed.login;
  }

  function observeLogin(lease: Lease, viewer: { login: string; id?: string }): void {
    if (!isCurrent(lease) || state.kind !== "signed-in") return;
    const { principal } = state;
    if (lease.principal?.userId !== principal.userId) return;
    if (viewer.id !== undefined && viewer.id !== principal.userId) return;
    if (viewer.login === "") return;
    announceLogin({ login: viewer.login, userId: principal.userId, generation: lease.generation });
  }

  /** Tells the login listeners about `observed` when it is a rename (`renameApplies`). */
  function announceLogin(observed: LoginObservation): void {
    if (!renameApplies(observed)) return;
    // Called inside a GitHub read: a listener that throws must not fail that read.
    for (const listener of loginListeners) {
      try {
        listener(observed);
      } catch (error) {
        console.error("purr: a login observation listener threw:", error);
      }
    }
  }

  async function adoptLogin(observed: LoginObservation): Promise<boolean> {
    return await enqueueStep(async () => {
      if (!renameApplies(observed)) return false;
      let adopted = false;
      await secretStore.exclusive(async () => {
        // Checked again under the lock: a transition need not wait for the step queue.
        if (!renameApplies(observed) || state.kind !== "signed-in") return;
        const saved = settingsStore.get();
        const entry = saved.identities?.find((i) => i.userId === observed.userId);
        if (entry !== undefined && entry.login !== observed.login) {
          settingsStore.set(upsertIdentity(saved, { ...entry, login: observed.login }).data);
        }
        const principal: Principal = { ...state.principal, login: observed.login };
        if (currentToken !== null) {
          try {
            deps.fingerprints.set(fingerprint(currentToken), principal);
          } catch {
            // persistence failure is non-fatal; the next relaunch reads the old login
          }
        }
        state = { ...state, principal };
        lastPrincipal = principal;
        lastKnown = principal;
        adopted = true;
      });
      return adopted;
    });
  }

  async function updateIdentityProfile(
    userId: string,
    patch: { label?: string | null; color?: IdentityTone },
  ): Promise<boolean> {
    if (patch.color !== undefined && !isIdentityTone(patch.color)) {
      throw new Error(`Invalid identity color: ${String(patch.color)}`);
    }
    const hasLabel = "label" in patch && patch.label !== undefined;
    const normalizedLabel = hasLabel ? normalizeIdentityLabel(patch.label ?? null) : undefined;
    return await enqueueStep(async () => {
      let found = false;
      await persistSettings((saved) => {
        const entry = saved.identities?.find((i) => i.userId === userId);
        if (!entry) return saved;
        found = true;
        const nextColor = patch.color ?? entry.color;
        const nextLabel = hasLabel ? normalizedLabel : entry.label;
        if (nextColor === entry.color && nextLabel === entry.label) return saved;
        // An explicit `label: undefined` tells the upsert to clear the label, not keep it.
        return upsertIdentity(saved, { ...entry, color: nextColor, label: nextLabel }).data;
      });
      return found;
    });
  }

  /** Edits the settings file under the cross-process credential lock. */
  async function persistSettings(
    edit: (saved: AccountSettingsData) => AccountSettingsData,
  ): Promise<void> {
    await secretStore.exclusive(async () => {
      settingsStore.set(edit(settingsStore.get()));
    });
  }

  /** Writes settings that decide the active identity: a legacy mode is then settled. */
  async function persistActive(
    edit: (saved: AccountSettingsData) => AccountSettingsData,
  ): Promise<void> {
    await persistSettings(edit);
    legacyGh = false;
    legacyExplicit = null;
  }

  /**
   * Settings for removing the active identity. Its app credential is detached first, so a
   * refresh already under way publishes nothing for it; a failed write puts it back.
   */
  async function persistRemoval(
    edit: (saved: AccountSettingsData) => AccountSettingsData,
  ): Promise<void> {
    const detached = appCredential;
    const gen = currentGeneration;
    appCredential = null;
    try {
      await persistActive(edit);
    } catch (err) {
      if (currentGeneration === gen && appCredential === null) appCredential = detached;
      throw err;
    }
  }

  const activateIdentity = (userId: string): Promise<Principal> =>
    whileLoading(() => switchTo(userId));

  async function switchTo(userId: string): Promise<Principal> {
    refuseIfPinned();
    secretStore.allowAgain();
    await ready;
    const entry = settingsStore.get().identities?.find((i) => i.userId === userId);
    if (!entry) throw new AccountChangedError("That identity is no longer listed");
    if (state.kind === "signed-in" && state.principal.userId === userId) {
      if (activeEntry()?.userId === userId) return state.principal;
    }
    // A pending candidate's outcome must not change the generation under this switch.
    const parked = candidate;
    dropCandidate();
    const candidateGen = generationOfChoice();
    // A failed switch keeps a signed-out identity's fallback check: it is retried at once.
    const unpark = (): void => {
      if (parked && !parked.signedIn && candidate === null && currentGeneration === parked.gen) {
        startCandidate(parked.token, parked.userId, { retryAt: deps.now() });
      }
    };
    let loaded: Loaded;
    let principal: Principal;
    try {
      loaded = await loadCredential(entry);
      principal = await verifyCredential(entry, loaded.token);
    } catch (err) {
      unpark();
      throw err;
    }
    return await enqueueStep(async () => {
      if (generationOfChoice() !== candidateGen) {
        throw new AccountChangedError("Account changed while switching identity");
      }
      await persistActive((saved) => {
        const current = saved.identities?.find((i) => i.userId === userId);
        if (!current) throw new AccountChangedError("That identity is no longer listed");
        // Refused since it was loaded. A sign-in replaced elsewhere is followed at the next lease.
        const ended = loaded.credential?.ended();
        if (ended && ended.reason !== "elsewhere") throw ended;
        return setActive(
          upsertIdentity(saved, { ...current, login: principal.login }).data,
          userId,
        );
      });
      // The credential was read for the entry as listed before the read.
      rememberLoaded(entry);
      appCredential = loaded.credential;
      transition({ kind: "signed-in", source: entry.source, principal }, loaded.token);
      return principal;
    });
  }

  type NextOutcome =
    | { kind: "verified"; loaded: Loaded; principal: Principal }
    | { kind: "unverified"; loaded: Loaded }
    // An unknown fallback token GitHub could not check yet: signed out until it is.
    | { kind: "pending"; loaded: Loaded }
    | { kind: "failed"; state: AccountState };

  async function prepareNext(next: StoredIdentity): Promise<NextOutcome> {
    let loaded: Loaded;
    try {
      loaded = await loadCredential(next, { allowStale: true });
    } catch (err) {
      if (err instanceof SecretStoreError) {
        return { kind: "failed", state: { kind: "signed-out", reason: "keychain", error: copy } };
      }
      if (err instanceof SignedOutError) {
        return { kind: "failed", state: { kind: "signed-out", reason: "none" } };
      }
      return {
        kind: "failed",
        state: {
          kind: "signed-out",
          reason: "rejected",
          ...(err instanceof CredentialNeedsSignIn && err.reason !== "elsewhere"
            ? { error: signInCopy(err.reason) }
            : {}),
        },
      };
    }
    // Not refreshed yet: unverified, as at boot; verification refreshes it once that works.
    if (loaded.stale) return { kind: "unverified", loaded };
    try {
      return { kind: "verified", loaded, principal: await verifyCredential(next, loaded.token) };
    } catch (err) {
      if (err instanceof IdentityMismatchError) {
        return {
          kind: "failed",
          state: { kind: "signed-out", reason: "mismatch", error: err.message },
        };
      }
      if (isUnauthorized(err)) {
        return { kind: "failed", state: { kind: "signed-out", reason: "rejected" } };
      }
      if (loaded.fallback) return { kind: "pending", loaded };
      // Offline: it becomes active unverified, as at boot, and is verified when GitHub answers.
      return { kind: "unverified", loaded };
    }
  }

  const removeIdentity = (userId: string): Promise<void> =>
    whileLoading(() => removeAndMoveOn(userId));

  async function removeAndMoveOn(userId: string): Promise<void> {
    refuseIfPinned();
    secretStore.allowAgain();
    await ready;
    const saved = settingsStore.get();
    const entry = saved.identities?.find((i) => i.userId === userId) ?? null;
    const isActiveIn = (s: AccountSettingsData): boolean =>
      s.mode !== "signed-out" && s.activeUserId === userId;
    const changed = (): AccountChangedError =>
      new AccountChangedError("Account changed while disconnecting");

    if (!isActiveIn(saved)) {
      if (!entry) return;
      await enqueueStep(async () => {
        // Decided again on the settings as they are now, under the lock: an activation queued
        // ahead (here or in another process) may have made this identity active. The entry and
        // its credential go in one critical section, so a newer sign-in's credential stays.
        await secretStore.exclusive(async () => {
          const cur = settingsStore.get();
          if (isActiveIn(cur)) throw changed();
          const removed = cur.identities?.find((i) => i.userId === userId);
          if (!removed) return;
          settingsStore.set(withoutIdentity(cur, userId));
          if (removed.source === "gh") return;
          try {
            await secretStore.delete(credentialName(profile.host, userId));
          } catch {
            // best effort deletion
          }
        });
      });
      return;
    }

    const next = nextAfter(saved, userId);
    const gen = generationOfChoice();
    dropCandidate();
    const outcome = next ? await prepareNext(next) : null;
    await enqueueStep(async () => {
      dropCandidate();
      if (generationOfChoice() !== gen) throw changed();
      await persistRemoval((cur) => {
        // Another process may have switched away from it, or removed the next identity.
        if (!isActiveIn(cur)) throw changed();
        const rest = withoutIdentity(cur, userId);
        if (next && !rest.identities?.some((i) => i.userId === next.userId)) throw changed();
        return next ? setActive(rest, next.userId) : { ...withoutActive(rest), mode: "signed-out" };
      });
      // The next identity's credential was read for its entry as listed before the read; a
      // refused keychain read loaded nothing.
      const refused =
        outcome?.kind === "failed" &&
        "reason" in outcome.state &&
        outcome.state.reason === "keychain";
      if (!refused) rememberLoaded(next);
      if (!next || !outcome) {
        appCredential = null;
        transition({ kind: "signed-out", reason: "user" }, null);
      } else if (outcome.kind === "verified") {
        appCredential = outcome.loaded.credential;
        transition(
          { kind: "signed-in", source: next.source, principal: outcome.principal },
          outcome.loaded.token,
        );
      } else if (outcome.kind === "unverified") {
        const token = outcome.loaded.token;
        appCredential = outcome.loaded.credential;
        transition({ kind: "unverified", source: next.source }, token, { userId: next.userId });
        startVerification(next.source, token, currentGeneration, fingerprint(token), next.userId);
      } else if (outcome.kind === "pending") {
        appCredential = null;
        transition({ kind: "signed-out", reason: "none" }, null);
        startCandidate(outcome.loaded.token, next.userId, { retryAt: deps.now() + 5_000 });
      } else {
        appCredential = null;
        transition(outcome.state, null);
      }
      // gh's own login is never touched.
      const removedSource = entry?.source ?? sourceOf(saved.mode);
      if (removedSource === "app" || removedSource === "token") {
        // Stored again since (a sign-in elsewhere): that credential is the new one.
        await deleteKeyBestEffort(userId, (e) => e === undefined);
      }
    });
  }

  async function signOut(): Promise<void> {
    refuseIfPinned();
    secretStore.allowAgain();
    await ready;
    const entry = activeEntry();
    if (entry) {
      await removeIdentity(entry.userId);
      return;
    }
    // No active identity entry (a legacy install, or already signed out).
    // Its credential is still in use while the settings are written: a failed write puts it back.
    await whileLoading(() => enqueueStep(signOutUnlisted));
  }

  async function signOutUnlisted(): Promise<void> {
    const cur = settingsStore.get();
    const legacySource = sourceOf(cur.mode);
    const listed = cur.identities?.some((i) => i.userId === cur.activeUserId) === true;
    const legacyKey =
      (legacySource === "app" || legacySource === "token") && cur.activeUserId && !listed
        ? cur.activeUserId
        : null;
    await persistRemoval((s) => ({ ...withoutActive(s), mode: "signed-out" }));
    appCredential = null;
    transition({ kind: "signed-out", reason: "user" }, null);
    if (legacyKey) await deleteKeyBestEffort(legacyKey, (e) => e === undefined);
  }

  async function confirm(userId: string): Promise<void> {
    refuseIfPinned();
    await ready;
    await enqueueStep(async () => {
      await secretStore.exclusive(async () => {
        const saved = settingsStore.get();
        const entry = saved.identities?.find((identity) => identity.userId === userId);
        if (!entry) throw new AccountChangedError("That identity is no longer stored");
        if (entry.confirmed) return;
        settingsStore.set(upsertIdentity(saved, { ...entry, confirmed: true }).data);
      });
    });
    resolveConfirmWaitersIfConfirmed();
  }

  return {
    ready,
    host(): HostProfile {
      return profile;
    },
    state(): AccountState {
      if (state.kind === "signed-in" && appCredential?.unsaved()) {
        const warning = refusedAgain ? UNSAVED_REFUSED_AGAIN_WARNING : UNSAVED_ROTATION_WARNING;
        return { ...state, warning, keychainRetry: true };
      }
      if (state.kind === "signed-out" && state.reason === "keychain") {
        return {
          ...state,
          ...(refusedAgain ? { error: refusedAgainCopy, refusedAgain: true as const } : {}),
          keychainRetry: true,
        };
      }
      return state;
    },
    generation(): number {
      return currentGeneration;
    },
    revision(): string {
      return `${accountKey}.${currentGeneration}`;
    },
    key(): string {
      return accountKey;
    },
    serves(): AccountServe {
      return serve;
    },
    lastKnownPrincipal(): Principal | null {
      return state.kind === "signed-in" ? state.principal : lastKnown;
    },
    async lease(): Promise<Lease> {
      await ready;
      if (retired) throw new SignedOutError("Account is signed out");
      saveLeftCredentials();
      // First of all: the token of a sign-in that is served no more is neither checked nor
      // refreshed, and what fails for it is no reason not to follow.
      if (isBehind()) await enqueueStep(runTtlCheck);
      // A new pair held by this account's own running refresh (it is held before its save
      // and publication finish) is that refresh's answer, not a pair to adopt: join it.
      if (appCredential && appTokenChanged(appCredential)) {
        await ownRefreshSettled(appCredential, currentGeneration);
      }
      if (appCredential) {
        const cred = appCredential;
        const gen = currentGeneration;
        void cred
          .retrySave()
          .then(() => adoptAppToken(cred, gen))
          .catch(() => {});
        // A token adopted elsewhere (a save retry, another process's refresh) and not yet
        // checked: verified before this lease serves it. Nothing to do while it is unchanged.
        if (state.kind === "signed-in" && appTokenChanged(cred)) {
          try {
            await adoptAppToken(cred, gen);
          } catch {
            // GitHub could not check it now: the verified token keeps serving until it expires,
            // and the account stays signed in. An expired one is not sent: `publishedPair` refuses,
            // once a credential stored since (another sign-in) was followed.
          }
        }
      }
      await checkAndRefreshExpiry();
      await enqueueStep(async () => {
        await runTtlCheck();
        await runRetryCheck();
      });
      // Another process may have confirmed: settings are shared, waiters are not.
      resolveConfirmWaitersIfConfirmed();
      // A rotated token being verified: requests wait for it rather than send the old one.
      await awaitCandidate();

      if (currentState().kind === "signed-out") {
        throw new SignedOutError("Account is signed out");
      }

      // The step may have followed the settings to another credential, or waited behind others, and
      // another account can become active during each of these waits: it is waited for as well.
      let waitedFor: number;
      do {
        waitedFor = currentGeneration;
        await awaitInFlightVerification();
        await publishedPair();
      } while (waitedFor !== currentGeneration);

      const ended = appCredential?.ended();
      if (ended) transition(signedOutAfter(ended), null);
      const current = currentState();
      if (current.kind === "signed-out") {
        throw new SignedOutError("Account is signed out");
      }

      if (current.kind === "unverified") {
        return makeLease("current", currentToken!, null);
      }

      return makeLease("current", currentToken!, current.principal);
    },
    isCurrent,
    canWrite(): boolean {
      return state.kind === "signed-in";
    },
    whenWritable(): Promise<void> {
      if (state.kind === "signed-in") {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        writableWaiters.push({ resolve, reject });
      });
    },
    async reportUnauthorized(
      lease: Lease,
      sentFingerprint: string | null,
      opts?: { allowRefresh?: boolean },
    ): Promise<boolean> {
      if (!isCurrent(lease)) {
        return false;
      }
      if (opts?.allowRefresh === false) {
        return await enqueueStep(async () => {
          return await runReportUnauthorized(lease, sentFingerprint, opts);
        });
      }
      // I2: dedupe concurrent calls per generation
      const gen = lease.generation;
      const existing = inFlightReportUnauthorizedByGen.get(gen);
      if (existing) {
        return await existing;
      }

      const promise = enqueueStep(async () => {
        return await runReportUnauthorized(lease, sentFingerprint, opts);
      }).finally(() => {
        inFlightReportUnauthorizedByGen.delete(gen);
      });
      inFlightReportUnauthorizedByGen.set(gen, promise);
      return await promise;
    },
    onChange(
      listener: (c: {
        previous: Principal | null;
        next: Principal | null;
        generation: number;
      }) => void,
    ): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observeLogin,
    onLoginObserved(listener: (observed: LoginObservation) => void): () => void {
      loginListeners.add(listener);
      return () => {
        loginListeners.delete(listener);
      };
    },
    adoptLogin,
    updateIdentityProfile,
    registerScoped(entry: AccountScoped): () => void {
      scopedEntries.add(entry);
      return () => {
        scopedEntries.delete(entry);
      };
    },
    identities(): StoredIdentity[] {
      return settingsStore.get().identities ?? [];
    },
    storedUserId(): string | null {
      return storedUser;
    },
    servedUserId(): string | null {
      return servedUser();
    },
    behind(): boolean {
      return isBehind();
    },
    signInStands(userId: string): boolean {
      return signInStands(settingsStore.get(), userId);
    },
    legacyUnrecorded(): boolean {
      if (serve !== "active") return false;
      const saved = settingsStore.get();
      if (activeIn(saved) !== null) return false;
      if (legacyGh) return sourceOf(saved.mode) === "gh";
      const pending = legacyExplicit;
      return (
        pending !== null &&
        saved.mode !== "signed-out" &&
        sourceOf(saved.mode) === pending.source &&
        saved.activeUserId === pending.userId &&
        !(saved.identities ?? []).some((i) => i.userId === pending.userId)
      );
    },
    identityStatus(userId: string): IdentityStatus {
      const saved = settingsStore.get();
      if (saved.mode !== "signed-out" && saved.activeUserId === userId) {
        return state.kind === "signed-out" && !isBehind() ? "needs-sign-in" : "active";
      }
      return "available";
    },
    confirmed(): boolean {
      // A confirmation from another process is seen here first: wake what waits for it.
      resolveConfirmWaitersIfConfirmed();
      return isConfirmed();
    },
    whenConfirmed(): Promise<void> {
      if (isConfirmed()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        confirmWaiters.push({ principal: lastPrincipal, resolve, reject });
      });
    },
    confirm,
    async ghAccounts(): Promise<GhAccountList> {
      return (
        (await deps.listGhAccounts?.(profile.host)) ?? {
          accounts: [],
          supported: false,
          installed: true,
        }
      );
    },
    activateIdentity,
    removeIdentity,
    activate,
    signOut,
    useGh,
    retryKeychain,
    retire,
    retirable(): boolean {
      const { kind, data } = settingsStore.read();
      return kind === "ok" && served(data).entry === null;
    },
    credentialStorage(): "keychain" | "file" | null {
      const src = served(settingsStore.get()).source;
      if (state.kind === "signed-in" || state.kind === "unverified") {
        if (src === "app" || src === "token") {
          return secretStore.kind;
        }
      }
      return null;
    },
  };
};
