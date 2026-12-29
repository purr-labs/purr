import {
  createAccount,
  type Account,
  type Lease,
  type Principal,
  type Viewer,
} from "../../src/account/account.ts";
import type { SignedInSet } from "../../src/identityContexts.ts";
import { fingerprint, type FingerprintStore } from "../../src/account/fingerprints.ts";
import type { GhAccountList } from "../../src/account/ghSource.ts";
import { inProcessRefreshing } from "../../src/account/credentialLock.ts";
import type { SecretStore } from "../../src/account/secrets.ts";
import {
  createInMemorySettingsStore,
  type AccountSettingsData,
  type SettingsStore,
  type StoredIdentity,
} from "../../src/account/settings.ts";

export function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

export function createInMemorySecretStore(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();
  return {
    kind: "keychain",
    data,
    allowAgain(): void {},
    refreshing: inProcessRefreshing(),
    async get(name: string): Promise<string | null> {
      return data.get(name) ?? null;
    },
    async set(name: string, value: string): Promise<void> {
      data.set(name, value);
    },
    async delete(name: string): Promise<void> {
      data.delete(name);
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = queue.then(fn, fn);
      queue = next.then(
        () => {},
        () => {},
      );
      return next;
    },
  };
}

export interface FakeTimerController {
  now: () => number;
  advance: (ms: number) => Promise<void>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createFakeTimerController(initialTime = 1_000_000): FakeTimerController {
  let currentTime = initialTime;
  const waiters: {
    until: number;
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
  }[] = [];

  const now = (): number => currentTime;

  const advance = async (ms: number): Promise<void> => {
    currentTime += ms;
    const ready = waiters.filter((w) => w.until <= currentTime);
    for (const w of ready) {
      const idx = waiters.indexOf(w);
      if (idx !== -1) waiters.splice(idx, 1);
      w.resolve();
    }
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };

  const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((resolve, reject) => {
      const entry = { until: currentTime + ms, resolve, reject, signal };
      waiters.push(entry);
      signal?.addEventListener(
        "abort",
        () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  };

  return { now, advance, sleep };
}

const tokenOf = (lease: Lease): string | null => lease.authorize("https://api.github.com/graphql");

/** A gh identity entry as settings store it. */
export const ghIdentity = (login: string, extra?: Partial<StoredIdentity>): StoredIdentity => ({
  userId: `U_${login}`,
  login,
  ghAccount: login,
  source: "gh",
  confirmed: true,
  addedAt: new Date(0).toISOString(),
  color: "purple",
  ...extra,
});

export interface IdentityHarness {
  account: Account;
  settings: SettingsStore;
  secrets: ReturnType<typeof createInMemorySecretStore>;
  fingerprints: FingerprintStore;
  /** gh's token per account name; `ghActive` is what an unpinned read returns. */
  gh: Map<string, string>;
  ghActive: { name: string | null };
  /** Whether `gh auth token --user` works (false: an old gh, or GH_TOKEN). */
  ghPinning: { supported: boolean };
  /** Every gh read, as the account name it was pinned to (null: unpinned). */
  ghReads: (string | null)[];
  /** The viewer each token answers for; a token absent here answers 401. */
  viewers: Map<string, Viewer>;
  /** Every token fetchViewer was asked about. */
  viewerCalls: string[];
  /** Set to make fetchViewer for a token wait (or fail) until the test says. */
  viewerHook: { fn: ((token: string) => Promise<void>) | null };
  advance(ms: number): void;
  /** Records `token` as known for `login` (as an earlier verification would have). */
  know(token: string, login: string): void;
}

/**
 * createAccount over fakes for identity tests: gh accounts by name, a keychain,
 * settings, and a viewer table keyed by token.
 */
export function identityHarness(opts?: {
  settings?: AccountSettingsData;
  hasPriorState?: boolean;
  ttlMs?: number;
  /** The token endpoint fetch (app refresh). */
  fetch?: typeof fetch;
  /** Replaces the gh account lister (default: the `gh` map's names). */
  listGhAccounts?: (host: string) => Promise<GhAccountList>;
  /** Runs before the account boots: fill gh, viewers, keychain (`secrets.data`) and fingerprints. */
  seed?: (h: Omit<IdentityHarness, "account">) => void;
}): IdentityHarness {
  let time = 1_000_000;
  const settings = createInMemorySettingsStore(opts?.settings ?? { mode: "auto" });
  const secrets = createInMemorySecretStore();
  const fingerprints = createInMemoryFingerprintStore();
  const gh = new Map<string, string>();
  const ghActive: { name: string | null } = { name: null };
  const ghPinning = { supported: true };
  const ghReads: (string | null)[] = [];
  const viewers = new Map<string, Viewer>();
  const viewerCalls: string[] = [];
  const viewerHook: IdentityHarness["viewerHook"] = { fn: null };

  const fakes: Omit<IdentityHarness, "account"> = {
    settings,
    secrets,
    fingerprints,
    gh,
    ghActive,
    ghPinning,
    ghReads,
    viewers,
    viewerCalls,
    viewerHook,
    advance(ms: number): void {
      time += ms;
    },
    know(token: string, login: string): void {
      fingerprints.set(fingerprint(token), { host: "github.com", userId: `U_${login}`, login });
    },
  };
  opts?.seed?.(fakes);

  const account = createAccount({
    host: "github.com",
    readGhToken: async (_host, ghAccount) => {
      ghReads.push(ghAccount);
      if (ghAccount !== null) {
        if (!ghPinning.supported) return null;
        return gh.get(ghAccount) ?? null;
      }
      return ghActive.name === null ? null : (gh.get(ghActive.name) ?? null);
    },
    listGhAccounts:
      opts?.listGhAccounts ??
      (async () => ({
        accounts: [...gh.keys()].map((name) => ({ name, active: name === ghActive.name })),
        supported: ghPinning.supported,
        installed: true,
      })),
    fetchViewer: async (lease) => {
      const token = tokenOf(lease);
      if (token === null) throw new Error("no token on the viewer lease");
      viewerCalls.push(token);
      if (viewerHook.fn) await viewerHook.fn(token);
      const viewer = viewers.get(token);
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
    fingerprints,
    now: () => time,
    ttlMs: opts?.ttlMs ?? 60_000,
    settings,
    secrets,
    hasPriorState: () => opts?.hasPriorState ?? false,
    ...(opts?.fetch ? { fetch: opts.fetch, clientId: "client_purr" } : {}),
  });

  return { account, ...fakes };
}

/** The set holding only `principal`: the one signed-in identity of a server with no other. */
export const onlySignedIn = (principal: Principal | null): SignedInSet => ({
  has: (owner) =>
    principal !== null && owner.host === principal.host && owner.userId === principal.userId,
});
