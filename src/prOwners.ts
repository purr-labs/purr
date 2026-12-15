// Which PRs this process owns (review-revision spec §2.5). A PR is owned
// while its kernel lock (`prLock.ts`) is held; acquiring reads the state
// under the lock, raises its epoch and persists it before anything is served.
// A process holds at most `budget` locks: opening past that releases the
// least recently used PR no window leases, and refuses the open when there is
// none. Windows lease the PRs they show through their event
// stream; a lease lapses `leaseGraceMs` after the window's last stream drops.

import { hostname } from "node:os";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createLedger, NotOwnerError, type Ledger } from "./ledger.ts";
import { tryLock as realTryLock, type PrLock } from "./prLock.ts";
import { clearTransactions } from "./reviewUndo.ts";
import * as store from "./state.ts";
import { storageRoot } from "./hostStorage.ts";
import { legacyKeyOfSlug } from "./providers/github/prKeys.ts";

interface OwnerInfo {
  host: string;
  pid: number;
  /** The owning server's port; null for a CLI owner, or one on another host. */
  port: number | null;
  cwd: string;
}

/** Another process holds the PR's lock. */
export class OwnedElsewhereError extends Error {
  readonly code = "owned_elsewhere";
  readonly owner: OwnerInfo | null;
  constructor(owner: OwnerInfo | null) {
    super(
      owner?.port
        ? `This PR is open in another purr window (port ${owner.port}, in ${owner.cwd}).`
        : `This PR is open in another purr process${owner ? ` (in ${owner.cwd})` : ""}.`,
    );
    this.owner = owner;
  }
}

/** Every held PR is leased or being released: nothing can be let go for another. */
export class OwnerBudgetError extends Error {
  readonly code = "owner_budget";
}

export interface PrOwnersOptions {
  /** How many PR locks the process holds at most. */
  budget?: number;
  /** How long a window's leases outlive its last event stream. */
  leaseGraceMs?: number;
  now?: () => number;
  tryLock?: (path: string) => Promise<PrLock | null>;
  /** What the owner file records; read at each acquisition and by `setPort`. */
  info?: () => { port: number | null; cwd: string };
  /** After a ledger is closed and drained, before its lock closes: drop what holds it. */
  onRelease?: (ledger: Ledger) => void;
  /** After a ledger's lock is acquired and held: notified with the new ledger and its host. */
  onAcquire?: (ledger: Ledger, host: string) => void;
  host?: string | (() => string);
}

export interface PrOwners {
  /** The ledger for the PR, acquiring it (and releasing an idle PR past the budget) if needed. */
  acquire(repo: string, number: number, host?: string): Promise<Ledger>;
  /** The held, not-closing ledger for the PR, if any. */
  get(repo: string, number: number): Ledger | undefined;
  /** Keys of the PRs whose locks are held (closing ones included). */
  held(): string[];
  /** Whether this process holds the PR's lock now (closing included), by `legacyKeyOfSlug`. */
  holds(key: string): boolean;
  /** A window's event stream opened; call the answer when it closes. */
  connect(window: string): () => void;
  /**
   * A window's current PR keys; an update with a `seq` not above the last one seen is ignored.
   * Answers whether the update was accepted.
   */
  lease(window: string, seq: number, prs: readonly string[]): boolean;
  /** Whether the window still leases (connected, or inside its grace after the last update). */
  windowLive(window: string): boolean;
  /** Whether a window leases the PR now. */
  leased(key: string): boolean;
  /** Releases one PR: closing, drained, dropped, unlocked (spec §2.5 steps 1–4). */
  release(key: string): Promise<void>;
  /** Releases every held PR (server close). */
  closeAll(): Promise<void>;
  /** Records the server's port in every held PR's owner file, and in every later one. */
  setPort(port: number): void;
  /** Also calls `listener` where `onRelease` is called; answers the unsubscribe. */
  onRelease(listener: (ledger: Ledger) => void): () => void;
  /**
   * Calls `listener` each time a lock is freshly acquired (never when `acquire` answers a held
   * ledger), with the PR's storage host; answers the unsubscribe.
   */
  onAcquire(listener: (ledger: Ledger, host: string) => void): () => void;
}

/** The owner file of a PR, as a process the lock refused reads it. */
const readOwner = (repo: string, number: number, host: string = "github.com"): OwnerInfo | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(store.ownerFileFor(repo, number, host), "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const h = "host" in parsed ? parsed.host : undefined;
  const pid = "pid" in parsed ? parsed.pid : undefined;
  const port = "port" in parsed ? parsed.port : undefined;
  const cwd = "cwd" in parsed ? parsed.cwd : undefined;
  if (typeof h !== "string" || typeof pid !== "number" || typeof cwd !== "string") return null;
  // A process on another host is never reachable (spec §2.5, Scope).
  const reachable = h === hostname() && typeof port === "number" ? port : null;
  return { host: h, pid, port: reachable, cwd };
};

interface Held {
  ledger: Ledger;
  lock: PrLock;
  lastUsed: number;
  host: string;
  /** Set once a release started; resolves when the lock is closed. */
  releasing?: Promise<void>;
}

interface Window {
  streams: number;
  seq: number;
  prs: ReadonlySet<string>;
  /** When the leases lapse once no stream is open; null while one is. */
  lapsesAt: number | null;
}

/** Whether a window's leases have lapsed at time `t`. */
const lapsed = (w: Window, t: number): boolean =>
  w.streams === 0 && (w.lapsesAt === null || t >= w.lapsesAt);

export const createPrOwners = ({
  budget = 32,
  leaseGraceMs = 60_000,
  now = Date.now,
  tryLock = realTryLock,
  info = () => ({ port: null, cwd: process.cwd() }),
  onRelease,
  onAcquire,
  host: hostOption,
}: PrOwnersOptions = {}): PrOwners => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: held PR locks
  const held = new Map<string, Held>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight PR ledger acquisitions
  const acquiring = new Map<string, Promise<Ledger>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR window leases
  const windows = new Map<string, Window>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PR lock release listeners
  const releaseListeners = new Set<(ledger: Ledger) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PR lock acquire listeners
  const acquireListeners = new Set<(ledger: Ledger, host: string) => void>();
  let port: number | null = null;
  /** Set by `closeAll`: no acquisition lands after it. */
  let closed = false;

  const resolveHost = (override?: string): string =>
    override ?? (typeof hostOption === "function" ? hostOption() : (hostOption ?? "github.com"));

  const writeOwner = (ledger: Ledger, host: string): void => {
    const { cwd, port: infoPort } = info();
    const owner: OwnerInfo = {
      host: hostname(),
      pid: process.pid,
      port: port ?? infoPort,
      cwd,
    };
    const file = store.ownerFileFor(ledger.repo, ledger.number, host);
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(owner));
      renameSync(temp, file);
    } catch {
      // Best effort: a refused second instance then names no owner.
      rmSync(temp, { force: true });
    }
  };

  /** Forgets windows whose leases have lapsed. */
  const prune = (): void => {
    const t = now();
    for (const [id, w] of windows) if (lapsed(w, t)) windows.delete(id);
  };

  const leased = (key: string): boolean => {
    const t = now();
    for (const w of windows.values()) if (w.prs.has(key) && !lapsed(w, t)) return true;
    return false;
  };

  const release = (key: string): Promise<void> => {
    const entry = held.get(key);
    if (!entry) return Promise.resolve();
    entry.releasing ??= (async () => {
      await entry.ledger.close();
      try {
        onRelease?.(entry.ledger);
        for (const listener of releaseListeners) listener(entry.ledger);
        clearTransactions(entry.ledger.key);
      } catch (error) {
        console.error(`purr: releasing ${key} failed`, error);
      } finally {
        // The owner file goes first: once the lock is free it names nobody.
        rmSync(store.ownerFileFor(entry.ledger.repo, entry.ledger.number, entry.host), {
          force: true,
        });
        entry.lock.close();
        held.delete(key);
      }
    })();
    return entry.releasing;
  };

  /** Acquisitions that passed `makeRoom` and whose lock is not yet held: slots already taken. */
  let reserved = 0;
  /** `makeRoom` runs one acquisition at a time, so each sees the slots the earlier ones took. */
  let roomTurn: Promise<unknown> = Promise.resolve();

  /**
   * Takes a slot for one acquisition: releases the least recently used
   * idle, unleased PRs until the held locks not being released, the slots
   * already taken and this one fit the budget, then waits until the locks
   * still closing have closed, so the process never holds more than
   * `budget`. Throws OwnerBudgetError when nothing idle can make room.
   */
  const takeSlot = async (): Promise<void> => {
    for (;;) {
      const releasing = [...held.values()].flatMap((h) => (h.releasing ? [h.releasing] : []));
      if (held.size - releasing.length + reserved + 1 > budget) {
        // A PR with a request running (a build included: the session
        // manager holds one while it builds) is in use, not idle.
        const victim = [...held.entries()]
          .filter(([key, h]) => !h.releasing && h.ledger.admitted === 0 && !leased(key))
          .toSorted(([, a], [, b]) => a.lastUsed - b.lastUsed)[0];
        if (!victim) {
          throw new OwnerBudgetError(
            `purr has ${budget} PRs open across your purr windows; close a tab and try again`,
          );
        }
        void release(victim[0]);
        continue;
      }
      if (held.size + reserved + 1 <= budget) {
        reserved += 1;
        return;
      }
      await Promise.race(releasing);
    }
  };

  const makeRoom = (): Promise<void> => {
    const turn = roomTurn.then(takeSlot);
    roomTurn = turn.catch(() => {});
    return turn;
  };

  const acquireNow = async (
    repo: string,
    number: number,
    key: string,
    resolvedHost: string,
  ): Promise<Ledger> => {
    await held.get(key)?.releasing;
    await makeRoom();
    // The slot is given back the moment the lock is held (it then counts in
    // `held`), or when the acquisition fails.
    const slot = { taken: true };
    const giveBack = (): void => {
      if (!slot.taken) return;
      slot.taken = false;
      reserved -= 1;
    };
    try {
      return await lockAndLoad(repo, number, key, giveBack, resolvedHost);
    } finally {
      giveBack();
    }
  };

  /** With a slot taken: the lock, the state read under it, its raised epoch, the ledger. */
  const lockAndLoad = async (
    repo: string,
    number: number,
    key: string,
    onHeld: () => void,
    resolvedHost: string,
  ): Promise<Ledger> => {
    if (closed) throw new NotOwnerError(key);
    mkdirSync(storageRoot("state", resolvedHost), { recursive: true });
    const lock = await tryLock(store.lockFileFor(repo, number, resolvedHost));
    if (!lock) throw new OwnedElsewhereError(readOwner(repo, number, resolvedHost));
    if (closed) {
      lock.close();
      throw new NotOwnerError(key);
    }
    try {
      const state = store.load(repo, number, resolvedHost);
      // Writing the epoch touches the file: a state file from before
      // `lastInteractionAt` keeps its recents position from its mtime now.
      state.lastInteractionAt ??= store.currentInteractionStamp(repo, number, resolvedHost);
      const epoch = (state.epoch ?? 0) + 1;
      state.epoch = epoch;
      store.save(repo, number, state, resolvedHost);
      let lastUsed = now();
      const ledger = createLedger({
        repo,
        number,
        epoch,
        state,
        save: (r, p, s) => store.save(r, p, s, resolvedHost),
        onAdmit: () => {
          const entry = held.get(key);
          if (entry) entry.lastUsed = now();
          else lastUsed = now();
        },
      });
      held.set(key, { ledger, lock, lastUsed, host: resolvedHost });
      onHeld();
      writeOwner(ledger, resolvedHost);
      onAcquire?.(ledger, resolvedHost);
      for (const listener of acquireListeners) listener(ledger, resolvedHost);
      return ledger;
    } catch (error) {
      lock.close();
      throw error;
    }
  };

  return {
    acquire: (repo, number, overrideHost) => {
      const key = legacyKeyOfSlug(repo, number);
      if (closed) return Promise.reject(new NotOwnerError(key));
      const current = held.get(key);
      if (current && !current.releasing) {
        current.lastUsed = now();
        return Promise.resolve(current.ledger);
      }
      const running = acquiring.get(key);
      if (running) return running;
      const resolvedHost = resolveHost(overrideHost);
      const work = acquireNow(repo, number, key, resolvedHost).finally(() => acquiring.delete(key));
      acquiring.set(key, work);
      return work;
    },
    get: (repo, number) => {
      const h = held.get(legacyKeyOfSlug(repo, number));
      return h && !h.releasing ? h.ledger : undefined;
    },
    held: () => [...held.keys()],
    holds: (key) => held.has(key),
    connect: (window) => {
      prune();
      const w = windows.get(window) ?? { streams: 0, seq: -1, prs: new Set(), lapsesAt: null };
      w.streams += 1;
      w.lapsesAt = null;
      windows.set(window, w);
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        w.streams -= 1;
        if (w.streams === 0) w.lapsesAt = now() + leaseGraceMs;
      };
    },
    lease: (window, seq, prs) => {
      prune();
      const w = windows.get(window) ?? {
        streams: 0,
        seq: -1,
        prs: new Set<string>(),
        lapsesAt: now() + leaseGraceMs,
      };
      if (seq <= w.seq) return false;
      w.seq = seq;
      w.prs = new Set(prs.map((p) => p.toLowerCase()));
      // A window whose stream cannot connect (the browser's connection
      // limit) keeps its leases by sending presence: each update renews them.
      if (w.streams === 0) w.lapsesAt = now() + leaseGraceMs;
      windows.set(window, w);
      return true;
    },
    windowLive: (window) => {
      const w = windows.get(window);
      return w !== undefined && !lapsed(w, now());
    },
    leased,
    release,
    closeAll: async () => {
      closed = true;
      await Promise.allSettled(acquiring.values());
      await Promise.all([...held.keys()].map(release));
    },
    onRelease: (listener) => {
      releaseListeners.add(listener);
      return () => void releaseListeners.delete(listener);
    },
    onAcquire: (listener) => {
      acquireListeners.add(listener);
      return () => void acquireListeners.delete(listener);
    },
    setPort: (p) => {
      port = p;
      for (const h of held.values()) writeOwner(h.ledger, h.host);
    },
  };
};
