import { randomUUID } from "node:crypto";
import { hostProfile, type HostProfile } from "./hostProfile.ts";
import { fingerprint, type FingerprintStore } from "./fingerprints.ts";
import { isUnauthorized } from "../githubErrors.ts";

export type Source = "gh" | "app" | "token";
export type Principal = { host: string; userId: string; login: string };
export type Viewer = { id: string; login: string };

export const isSamePrincipal = (
  a: Principal | null | undefined,
  b: Principal | null | undefined,
): boolean => Boolean(a && b && a.host === b.host && a.userId === b.userId);
export type AccountState =
  | { kind: "signed-out"; reason: "none" | "user" | "rejected" }
  | { kind: "unverified"; source: Source }
  | { kind: "signed-in"; source: Source; principal: Principal };

export interface Lease {
  readonly kind: "current" | "candidate"; // candidate: viewer validation of a credential not yet active
  readonly generation: number;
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

export class SignedOutError extends Error {
  constructor(message = "signed out") {
    super(message);
    this.name = "SignedOutError";
  }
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
  reportUnauthorized(lease: Lease): Promise<void>;
  ghAvailable(): boolean;
  lastKnownPrincipal(): Principal | null;
  onChange(
    listener: (c: {
      previous: Principal | null;
      next: Principal | null;
      generation: number;
    }) => void,
  ): () => void;
}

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
}): Account => {
  const profile = hostProfile(deps.host);
  const ttlMs = deps.ttlMs ?? 60_000;
  const bootNonce = randomUUID();

  let currentGeneration = 1;
  let state: AccountState = { kind: "signed-out", reason: "none" };
  let currentToken: string | null = null;
  let lastReadTime = 0;
  let lastViewerAttemptTime = 0;
  let lastPrincipal: Principal | null = null;
  let lastKnown: Principal | null = null;
  let lastRejectedToken: string | null = null;
  let ghAvailable = false;

  const rejectedFingerprints = new Set<string>();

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
    return {
      kind,
      generation: gen,
      profile,
      principal,
      writable: kind === "current" && principal !== null,
      authorize(url: string) {
        return authorizeUrl(token, profile, url);
      },
    };
  }

  interface InFlightVerification {
    readonly promise: Promise<void>;
    readonly token: string;
    readonly gen: number;
    wait(): Promise<void>;
    resolve(): void;
    cancel(err: Error): void;
  }

  let inFlightVerification: InFlightVerification | null = null;
  const inFlightReportUnauthorizedByGen = new Map<number, Promise<void>>();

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

  function startVerification(token: string, gen: number, fp: string): void {
    const waiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
    let settled = false;

    const verifyPromise = verifyCandidate(token, gen, fp);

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
    clearInFlightVerification(next, token);

    const previous = lastPrincipal;
    const isBoot = opts?.boot === true;

    if (!isBoot) {
      currentGeneration++;
    }

    state = next;
    currentToken = token;

    let nextPrincipal: Principal | null = null;
    if (next.kind === "signed-in") {
      nextPrincipal = next.principal;
      lastPrincipal = next.principal;
      lastKnown = next.principal;
      resolveWritableWaiters();
    } else {
      lastPrincipal = null;
      if (next.kind === "signed-out") {
        rejectWritableWaiters();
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

  async function verifyCandidate(token: string, gen: number, fp: string): Promise<void> {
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
      transition({ kind: "signed-in", source: "gh", principal }, token);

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
        // M3: Remember rejected token's fingerprint
        rejectedFingerprints.add(fp);
        lastRejectedToken = token;
        transition({ kind: "signed-out", reason: "rejected" }, null);
      } else {
        lastViewerAttemptTime = deps.now();
      }
    }
  }

  async function handleTokenTransition(newToken: string | null): Promise<void> {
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
    startVerification(newToken, currentGeneration, fp);
  }

  const readGhToken = async (host: string): Promise<string | null> => {
    const token = await deps.readGhToken(host);
    ghAvailable = token !== null;
    return token;
  };

  async function runInitialLoad(): Promise<void> {
    lastReadTime = deps.now();
    const token = await readGhToken(profile.host);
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
    startVerification(token, currentGeneration, fp);
  }

  async function runTtlCheck(): Promise<void> {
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
    if (deps.now() - lastViewerAttemptTime < 5_000) {
      return;
    }
    if (inFlightVerification !== null) {
      return;
    }
    startVerification(currentToken, currentGeneration, fingerprint(currentToken));
  }

  async function runReportUnauthorized(lease: Lease): Promise<void> {
    if (!isCurrent(lease)) return;
    lastReadTime = deps.now();
    const newToken = await readGhToken(profile.host);
    // I2: re-check isCurrent(lease) after await
    if (!isCurrent(lease)) return;

    if (newToken === currentToken) {
      if (currentToken) {
        rejectedFingerprints.add(fingerprint(currentToken));
        lastRejectedToken = currentToken;
      }
      transition({ kind: "signed-out", reason: "rejected" }, null);
      return;
    }

    await handleTokenTransition(newToken);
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

  return {
    ready,
    host(): HostProfile {
      return profile;
    },
    state(): AccountState {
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
    async reportUnauthorized(lease: Lease): Promise<void> {
      if (!isCurrent(lease)) {
        return;
      }
      // I2: dedupe concurrent calls per generation
      const gen = lease.generation;
      const existing = inFlightReportUnauthorizedByGen.get(gen);
      if (existing) {
        await existing;
        return;
      }

      const promise = enqueueStep(async () => {
        await runReportUnauthorized(lease);
      }).finally(() => {
        inFlightReportUnauthorizedByGen.delete(gen);
      });
      inFlightReportUnauthorizedByGen.set(gen, promise);
      await promise;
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
  };
};
