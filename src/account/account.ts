import { randomUUID } from "node:crypto";
import { hostProfile, type HostProfile } from "./hostProfile.ts";
import { fingerprint, type FingerprintStore } from "./fingerprints.ts";
import { SecretStoreError, type SecretStore } from "./secrets.ts";
import {
  createInMemorySettingsStore,
  sourceOf,
  type AccountMode,
  type SettingsStore,
} from "./settings.ts";
import { isUnauthorized } from "../githubErrors.ts";
import {
  createAppCredential,
  CredentialNeedsSignIn,
  parseStoredCredential,
  RefreshTransientError,
  serializeCredential,
  signInCopy,
  UNSAVED_REFUSED_AGAIN_WARNING,
  UNSAVED_ROTATION_WARNING,
  type AppCredential,
} from "./appCredential.ts";

export type { AccountMode, SettingsStore };
export type Source = "gh" | "app" | "token";
export type Principal = { host: string; userId: string; login: string };
export type Viewer = { id: string; login: string };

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

export const isGhMode = (mode: AccountMode): boolean => sourceOf(mode) === "gh";
export type AccountState =
  | {
      kind: "signed-out";
      reason: "none" | "user" | "rejected" | "keychain";
      error?: string;
      keychainRetry?: true;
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
  readonly writable: boolean; // captured: true only for a current lease of a signed-in account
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

export class SignedOutError extends Error {
  constructor(message = "signed out") {
    super(message);
    this.name = "SignedOutError";
  }
}

export interface AccountScoped {
  name: string;
  reset(generation: number): void;
}

export interface Account {
  ready: Promise<void>; // first credential load + (if needed) verification attempt done
  host(): HostProfile;
  state(): AccountState;
  generation(): number;
  revision(): string; // opaque; changes iff generation changes
  lease(): Promise<Lease>; // awaits ready; refreshes the source if its TTL elapsed; rejects SignedOutError
  isCurrent(lease: Lease): boolean;
  canWrite(): boolean; // signed-in only
  whenWritable(): Promise<void>;
  reportUnauthorized(
    lease: Lease,
    sentFingerprint: string | null,
    opts?: { allowRefresh?: boolean },
  ): Promise<boolean>;
  ghAvailable(): boolean;
  lastKnownPrincipal(): Principal | null;
  onChange(
    listener: (c: {
      previous: Principal | null;
      next: Principal | null;
      generation: number;
    }) => void,
  ): () => void;
  registerScoped(entry: AccountScoped): () => void;
  useGh(): Promise<Principal>;
  activate(
    source: "app" | "token",
    tokenOrCredential: string | AppCredential,
    opts?: { expectedGeneration?: number; signal?: AbortSignal },
  ): Promise<Principal>;
  signOut(): Promise<void>;
  mode(): "auto" | { source: Source } | "signed-out";
  credentialStorage(): "keychain" | "file" | null;
  retryKeychain(): Promise<void>;
}

/** `again`: the user's own Try again was refused too. */
export const keychainRefusalCopy = (
  platform: NodeJS.Platform = process.platform,
  opts?: { again?: boolean },
): string => {
  const again = opts?.again === true;
  return platform === "darwin"
    ? `${again ? "macOS refused again, so purr still can't open" : "macOS didn't let purr open"} your saved GitHub sign-in. Choose Try again and pick Always Allow when your Mac asks, or use GitHub CLI below, which doesn't need the keychain.`
    : `${again ? "The system keychain refused again, so purr still can't open" : "The system keychain didn't let purr open"} your saved GitHub sign-in. Unlock it and choose Try again, or use GitHub CLI below, which doesn't need the keychain.`;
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

export const createAccount = (deps: {
  host: string;
  readGhToken: (host: string) => Promise<string | null>;
  fetchViewer: (lease: Lease) => Promise<Viewer>;
  fingerprints: FingerprintStore;
  now: () => number;
  ttlMs?: number;
  settings?: SettingsStore;
  secrets?: SecretStore;
  clientId?: string;
  fetch?: typeof fetch;
  onRefreshNetworkError?: (err: RefreshTransientError) => void;
  platform?: NodeJS.Platform;
}): Account => {
  const profile = hostProfile(deps.host);
  const ttlMs = deps.ttlMs ?? 60_000;
  const bootNonce = randomUUID();
  const customFetch = deps.fetch ?? globalThis.fetch;
  const platform = deps.platform ?? process.platform;
  const copy = keychainRefusalCopy(platform);
  const refusedAgainCopy = keychainRefusalCopy(platform, { again: true });

  const settingsStore = deps.settings ?? createInMemorySettingsStore({ mode: "auto" });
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
  };
  const secretStore = deps.secrets ?? inMemorySecrets;

  let currentGeneration = 1;
  let state: AccountState = { kind: "signed-out", reason: "none" };
  let currentToken: string | null = null;
  let appCredential: ReturnType<typeof createAppCredential> | null = null;
  let lastReadTime = 0;
  let lastViewerAttemptTime = 0;
  let lastPrincipal: Principal | null = null;
  let lastKnown: Principal | null = null;
  let lastRejectedToken: string | null = null;
  let refreshedThenRefusedToken: string | null = null;
  let refreshedDuringVerifyToken: string | null = null;
  let ghAvailable = false;
  // The user's last Try again was refused too; any state change clears it.
  let refusedAgain = false;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: rejected auth fingerprints
  const rejectedFingerprints = new Set<string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: account scoped cache and controller listeners
  const scopedEntries = new Set<AccountScoped>();

  // oxlint-disable-next-line purr/no-adhoc-state -- registry: account transition listeners
  const listeners = new Set<
    (c: { previous: Principal | null; next: Principal | null; generation: number }) => void
  >();
  let writableWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];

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

  function makeLease(
    kind: "current" | "candidate",
    token: string,
    principal: Principal | null,
    gen = currentGeneration,
  ): Lease {
    const lease: Lease = {
      kind,
      generation: gen,
      source: sourceOf(settingsStore.get().mode) ?? undefined,
      profile,
      principal,
      writable: kind === "current" && principal !== null,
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

  function startVerification(source: Source, token: string, gen: number, fp: string): void {
    const waiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
    let settled = false;

    const verifyPromise = verifyCandidate(source, token, gen, fp);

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
  function transition(next: AccountState, token: string | null, opts?: { boot?: boolean }): void {
    refusedAgain = false;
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

  async function verifyCandidate(
    source: Source,
    token: string,
    gen: number,
    fp: string,
  ): Promise<void> {
    const candidateLease = makeLease("candidate", token, null, gen);

    try {
      const viewer = await deps.fetchViewer(candidateLease);

      // C1 check after await: bail out if token or generation changed while in flight
      if (currentToken !== token || currentGeneration !== gen) {
        return;
      }

      const principal: Principal = {
        host: profile.host,
        userId: viewer.id,
        login: viewer.login,
      };
      transition({ kind: "signed-in", source, principal }, token);

      // I1: persistence failure is non-fatal; apply state transition first
      try {
        deps.fingerprints.set(fp, principal);
      } catch {
        // persistence failure ignored
      }
    } catch (err: unknown) {
      // C1 check after await
      if (currentToken !== token || currentGeneration !== gen) {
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
            if (refreshed && currentToken && currentToken !== token) {
              refreshedDuringVerifyToken = currentToken;
              if (
                inFlightVerification &&
                inFlightVerification.gen === gen &&
                inFlightVerification.token === token
              ) {
                inFlightVerification.token = currentToken;
              }
              await verifyCandidate(source, currentToken, gen, fingerprint(currentToken));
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

  async function handleTokenTransition(newToken: string | null): Promise<void> {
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
      return;
    }

    // Unknown token: transition to unverified and emit onChange(next: null) if was signed in (M1)
    transition({ kind: "unverified", source: "gh" }, newToken);
    startVerification("gh", newToken, currentGeneration, fp);
  }

  const readGhToken = async (host: string): Promise<string | null> => {
    const token = await deps.readGhToken(host);
    ghAvailable = token !== null;
    return token;
  };

  function makeAppCredential(userId: string, initial: AppCredential) {
    return createAppCredential({
      key: `${profile.host}:${userId}`,
      initial,
      store: secretStore,
      profile,
      now: deps.now,
      fetch: customFetch,
      clientId: deps.clientId,
      isSignedOut: () => {
        const cur = settingsStore.get();
        return (
          cur.mode === "signed-out" || sourceOf(cur.mode) !== "app" || cur.activeUserId !== userId
        );
      },
    });
  }

  async function loadStoredAppCredential(opts?: { boot?: boolean }): Promise<void> {
    const boot = opts?.boot === true;
    const saved = settingsStore.get();
    const source = sourceOf(saved.mode);
    if ((source !== "app" && source !== "token") || !saved.activeUserId) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }
    const keyName = `${profile.host}:${saved.activeUserId}`;
    let stored: string | null = null;
    try {
      stored = await secretStore.get(keyName);
    } catch {
      if (boot) {
        transition(
          {
            kind: "signed-out",
            reason: "keychain",
            error: copy,
          },
          null,
          { boot: true },
        );
      }
      return;
    }
    if (!stored) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }

    let token = stored;
    if (source === "app") {
      appCredential = makeAppCredential(saved.activeUserId, parseStoredCredential(stored));
      token = appCredential.current();
      transition({ kind: "unverified", source }, token, { boot });
      try {
        await checkAndRefreshExpiry();
        if (state.kind === "signed-out") return;
        token = currentToken!;
      } catch {
        return;
      }
    }

    const fp = fingerprint(token);
    const known = deps.fingerprints.get(fp);
    if (known) {
      transition({ kind: "signed-in", source, principal: known }, token, { boot });
      return;
    }

    transition({ kind: "unverified", source }, token, { boot });
    startVerification(source, token, currentGeneration, fp);
  }

  async function retryKeychain(): Promise<void> {
    await ready;
    await enqueueStep(async () => {
      if (state.kind === "signed-out" && state.reason === "keychain") {
        secretStore.allowAgain();
        await loadStoredAppCredential();
        // A refused read leaves the state as it was (no transition).
        refusedAgain = state.kind === "signed-out" && state.reason === "keychain";
        return;
      }
      if (state.kind === "signed-in" && appCredential?.unsaved()) {
        const credential = appCredential;
        secretStore.allowAgain();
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
    lastReadTime = deps.now();
    const saved = settingsStore.get();
    const source = sourceOf(saved.mode);

    // Check gh token to know ghAvailable
    const ghTok = await readGhToken(profile.host);

    if (saved.mode === "signed-out" || source === null) {
      transition({ kind: "signed-out", reason: "user" }, null, { boot: true });
      return;
    }

    if (source === "app" || source === "token") {
      await loadStoredAppCredential({ boot: true });
      return;
    }

    // Default: source === "gh" ("auto" or { source: "gh" })
    const token = ghTok;
    if (!token) {
      transition({ kind: "signed-out", reason: "none" }, null, { boot: true });
      return;
    }

    const fp = fingerprint(token);
    const known = deps.fingerprints.get(fp);
    if (known) {
      transition({ kind: "signed-in", source: "gh", principal: known }, token, { boot: true });
      return;
    }

    transition({ kind: "unverified", source: "gh" }, token, { boot: true });
    startVerification("gh", token, currentGeneration, fp);
  }

  async function runTtlCheck(): Promise<void> {
    const currentMode = settingsStore.get().mode;
    if (!isGhMode(currentMode)) {
      return;
    }
    if (deps.now() - lastReadTime < ttlMs) {
      return;
    }
    lastReadTime = deps.now();
    const newToken = await readGhToken(profile.host);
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
    await handleTokenTransition(newToken);
  }

  async function runRetryCheck(): Promise<void> {
    if (state.kind !== "unverified" || !currentToken) {
      return;
    }
    if (lastViewerAttemptTime !== 0 && deps.now() - lastViewerAttemptTime < 5_000) {
      return;
    }
    if (inFlightVerification !== null) {
      return;
    }
    startVerification(state.source, currentToken, currentGeneration, fingerprint(currentToken));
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

  async function refreshAppToken(opts?: { early?: boolean }): Promise<boolean> {
    const credential = appCredential;
    if (!credential?.canRefresh()) return false;
    const gen = currentGeneration;
    try {
      await credential.refresh();
      if (appCredential !== credential || currentGeneration !== gen) {
        return false;
      }
      currentToken = credential.current();
      if (state.kind === "signed-in") {
        try {
          deps.fingerprints.set(fingerprint(currentToken), state.principal);
        } catch {
          /* non-fatal */
        }
      }
      return true;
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
        if (err.reason === "elsewhere") {
          appCredential = null;
          transition({ kind: "signed-out", reason: "none" }, null);
        } else {
          clearAndSignOutRejected(signInCopy(err.reason));
        }
        return false;
      }
      if (err instanceof RefreshTransientError) {
        deps.onRefreshNetworkError?.(err);
      }
      throw err;
    }
  }

  async function checkAndRefreshExpiry(): Promise<void> {
    if (appCredential?.expired()) {
      await refreshAppToken();
    } else if (appCredential?.expiresSoon()) {
      void refreshAppToken({ early: true }).catch(() => {});
    }
  }

  async function runReportUnauthorized(
    lease: Lease,
    sentFingerprint: string | null,
    opts?: { allowRefresh?: boolean },
  ): Promise<boolean> {
    if (!isCurrent(lease)) return false;
    const currentMode = settingsStore.get().mode;

    if (sourceOf(currentMode) === "app") {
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

    if (!isGhMode(currentMode)) {
      if (currentToken) {
        rejectedFingerprints.add(fingerprint(currentToken));
        lastRejectedToken = currentToken;
      }
      transition({ kind: "signed-out", reason: "rejected" }, null);
      return false;
    }

    lastReadTime = deps.now();
    const newToken = await readGhToken(profile.host);
    if (!isCurrent(lease)) return false;

    if (newToken === currentToken) {
      if (currentToken) {
        rejectedFingerprints.add(fingerprint(currentToken));
        lastRejectedToken = currentToken;
      }
      transition({ kind: "signed-out", reason: "rejected" }, null);
      return false;
    }

    await handleTokenTransition(newToken);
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
  })();

  const isCurrent = (lease: Lease): boolean => {
    if (lease.kind !== "current") {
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

  async function activate(
    source: "app" | "token",
    tokenOrCredential: string | AppCredential,
    opts?: { expectedGeneration?: number; signal?: AbortSignal },
  ): Promise<Principal> {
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
    return await verifyThen(
      source,
      token,
      candidateGen,
      async (principal) => {
        const keyName = `${profile.host}:${principal.userId}`;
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
          try {
            settingsStore.set({ mode: { source }, activeUserId: principal.userId });
          } catch (settingsErr) {
            await undo();
            throw settingsErr;
          }
          appCredential = source === "app" ? makeAppCredential(principal.userId, credential) : null;
          transition({ kind: "signed-in", source, principal }, token);
        });
      },
      "Account changed during activation",
      opts?.expectedGeneration,
      opts?.signal,
    );
  }

  async function signOut(): Promise<void> {
    secretStore.allowAgain();
    await ready;
    await enqueueStep(async () => {
      const current = state;
      const saved = settingsStore.get();
      let userIdToDelete: string | null = null;
      if (
        current.kind === "signed-in" &&
        (current.source === "app" || current.source === "token")
      ) {
        userIdToDelete = current.principal.userId;
      } else if (saved.activeUserId) {
        userIdToDelete = saved.activeUserId;
      }

      settingsStore.set({ mode: "signed-out" });
      appCredential = null;
      transition({ kind: "signed-out", reason: "user" }, null);

      if (userIdToDelete) {
        const keyName = `${profile.host}:${userIdToDelete}`;
        try {
          await secretStore.exclusive(async () => {
            await secretStore.delete(keyName);
          });
        } catch {
          // best effort deletion
        }
      }
    });
  }

  async function useGh(): Promise<Principal> {
    await ready;
    const candidateGen = currentGeneration;
    const token = await readGhToken(profile.host);
    if (!token) {
      throw new SignedOutError(`Not signed in to GitHub CLI for host ${profile.host}`);
    }

    return await verifyThen(
      "gh",
      token,
      candidateGen,
      (principal) => {
        settingsStore.set({ mode: { source: "gh" } });
        appCredential = null;
        transition({ kind: "signed-in", source: "gh", principal }, token);
      },
      "Account changed during useGh",
    );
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
          ...(refusedAgain ? { error: refusedAgainCopy } : {}),
          keychainRetry: true,
        };
      }
      return state;
    },
    generation(): number {
      return currentGeneration;
    },
    revision(): string {
      return `${bootNonce}.${currentGeneration}`;
    },
    ghAvailable(): boolean {
      return ghAvailable;
    },
    lastKnownPrincipal(): Principal | null {
      return state.kind === "signed-in" ? state.principal : lastKnown;
    },
    async lease(): Promise<Lease> {
      await ready;
      if (appCredential) {
        const cred = appCredential;
        void cred
          .retrySave()
          .then(() => {
            if (appCredential === cred) {
              try {
                currentToken = cred.current();
              } catch {
                // ignore
              }
            }
          })
          .catch(() => {});
      }
      await checkAndRefreshExpiry();
      await enqueueStep(async () => {
        await runTtlCheck();
        await runRetryCheck();
      });

      if (currentState().kind === "signed-out") {
        throw new SignedOutError("Account is signed out");
      }

      await awaitInFlightVerification();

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
    registerScoped(entry: AccountScoped): () => void {
      scopedEntries.add(entry);
      return () => {
        scopedEntries.delete(entry);
      };
    },
    activate,
    signOut,
    useGh,
    retryKeychain,
    mode(): "auto" | { source: Source } | "signed-out" {
      return settingsStore.get().mode;
    },
    credentialStorage(): "keychain" | "file" | null {
      const src = sourceOf(settingsStore.get().mode);
      if (state.kind === "signed-in" || state.kind === "unverified") {
        if (src === "app" || src === "token") {
          return secretStore.kind;
        }
      }
      return null;
    },
  };
};
