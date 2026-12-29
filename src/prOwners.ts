// Which PRs this process owns (review-revision spec §2.5). A PR is owned
// while its kernel lock (`prLock.ts`) is held; acquiring reads the state
// under the lock, raises its epoch and persists it before anything is served.
// A process holds at most `budget` locks: opening past that releases the
// least recently used PR no window leases, and refuses the open when there is
// none. Windows lease the PRs they show through their event
// stream; a lease lapses `leaseGraceMs` after the window's last stream drops.
//
// One registry serves every host and local provider of the process, so they share one budget:
// it names a change by its `ChangeKey` alone. What serves a single host goes through that
// host's view of it (`forHost`), which names PRs without a host and never another host's.

import { hostname } from "node:os";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { PrRef } from "@purr/github-refs";
import { createLedger, NotOwnerError, type Ledger } from "./ledger.ts";
import { normalizeHost } from "./account/hostProfile.ts";
import { tryLock as realTryLock, type PrLock } from "./prLock.ts";
import type { OperationRegistryOptions } from "./operations.ts";
import {
  changeKey,
  changeName,
  githubChangeRef,
  type ChangeKey,
  type ChangeKeyRef,
  type ChangeRef,
} from "./providers/dispatch.ts";
import {
  ensureLocalChangeDir,
  localChangeFiles,
  requireCanonical,
} from "./providers/local/namespace.ts";
import { clearTransactions } from "./reviewUndo.ts";
import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";
import { storageRoot } from "./hostStorage.ts";
import { refFromLocator } from "./providers/github/prKeys.ts";
import { parseLocalLocator } from "./providers/localLocator.ts";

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

/**
 * A PR can't be let go (`cause`): its lock stays held until the process ends, and it can't be
 * acquired again before that.
 */
export class ReleaseFailedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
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
  onRelease?: (ledger: Ledger, change: ChangeRef) => void;
  /**
   * After a ledger's lock is acquired and held: notified with the new ledger and its host. The PR
   * is owned by then, whatever fails here: a throw is logged and fails no acquisition.
   */
  onAcquire?: (ledger: Ledger, host: string, change: ChangeRef) => void;
  /** Each ledger's operation registry bounds (defaults: `createOperationRegistry`'s). */
  operations?: OperationRegistryOptions;
  /** A change as a log line names it (default: `changeName`). */
  logName?: (change: ChangeKeyRef) => string;
}

/** How `acquireChange` acquires. */
export interface AcquireOptions {
  /**
   * Runs on a fresh acquisition once the lock is held and the state loaded, before the ledger is
   * held, returned or any listener notified; a failure releases the lock and fails the acquire.
   */
  prepare?: (ledger: Ledger) => Promise<void>;
}

/** One host's view of the shared registry: it never names or hears of another host's PR. */
export interface HostOwners {
  /** The ledger for the PR, acquiring it (and releasing an idle one past the budget) if needed. */
  acquire(repo: string, number: number): Promise<Ledger>;
  /** The held, not-closing ledger for the PR, if any. */
  get(repo: string, number: number): Ledger | undefined;
  /** Whether a window leases the PR now. */
  leased(ref: PrRef): boolean;
  /** Whether this process holds the PR's lock now (closing included). */
  holds(ref: PrRef): boolean;
  /** Releases the PR, as `PrOwners.release`: it rejects with `ReleaseFailedError` alone. */
  release(ref: PrRef): Promise<void>;
  /** This host's PRs being released, with those whose release failed: their locks are still held. */
  releasing(): PrRef[];
  /** `PrOwners.onAcquire`, for this host's PRs. */
  onAcquire(listener: (ledger: Ledger, ref: PrRef) => void): () => void;
  /** `PrOwners.onRelease`, for this host's PRs. */
  onRelease(listener: (ledger: Ledger, ref: PrRef) => void): () => void;
}

export interface PrOwners {
  /** The registry as `host` sees it: the same locks, leases and budget, its own PRs alone. */
  forHost(host: string): HostOwners;
  /**
   * The ledger for `change`, acquiring it (and releasing an idle one past the budget) if needed:
   * a GitHub PR's files in its host's storage, a local change's in its own namespace. Every
   * listener is told `change` itself.
   */
  acquireChange(change: ChangeRef, options?: AcquireOptions): Promise<Ledger>;
  /** The held, not-closing ledger for `change`, if any. */
  getChange(change: ChangeKeyRef): Ledger | undefined;
  /** The changes whose locks are held (closing ones included), as messages name them (`changeName`). */
  held(): string[];
  /** Whether this process holds the change's lock now (closing included). */
  holds(key: ChangeKey): boolean;
  /** A window's event stream opened; call the answer when it closes. */
  connect(window: string): () => void;
  /**
   * A window's current changes; an update with a `seq` not above the last one seen is ignored.
   * Answers whether the update was accepted.
   */
  lease(window: string, seq: number, prs: readonly ChangeKey[]): boolean;
  /** Whether the window still leases (connected, or inside its grace after the last update). */
  windowLive(window: string): boolean;
  /** Whether a window leases the PR now. */
  leased(key: ChangeKey): boolean;
  /** The keys of all changes a window leases now. */
  leasedKeys(): ReadonlySet<ChangeKey>;
  /**
   * Calls `listener` when what is leased may have changed: after each accepted update, and when
   * a window's leases lapse. Answers the unsubscribe.
   */
  onLeases(listener: () => void): () => void;
  /** Releases one PR: closing, drained, dropped, unlocked (spec §2.5 steps 1–4). */
  release(key: ChangeKey): Promise<void>;
  /** Releases every held PR (server close), waiting for each; one that fails is logged. */
  closeAll(): Promise<void>;
  /** Records the server's port in every held PR's owner file, and in every later one. */
  setPort(port: number): void;
  /** Also calls `listener` where `onRelease` is called; answers the unsubscribe. */
  onRelease(listener: (ledger: Ledger, change: ChangeRef) => void): () => void;
  /**
   * Calls `listener` with a change as its release starts, before the requests it admitted are
   * waited for: to give up what they wait for. Answers the unsubscribe.
   */
  onReleasing(listener: (change: ChangeRef) => void): () => void;
  /**
   * Waits for `step`, given a change, between its last admitted request and `onRelease`: for what
   * still writes the change's files. One that fails is logged, and the lock goes all the same.
   * Answers the unsubscribe.
   */
  beforeUnlock(step: (change: ChangeRef) => Promise<void>): () => void;
  /**
   * Runs `use` while no other process has the change `locator`: under its lock here, or under one
   * taken for as long as that lasts. False, without running it, when another process has it, or
   * this one can't let go of it.
   */
  exclusively(locator: string, use: () => Promise<void>): Promise<boolean>;
  /**
   * Calls `listener` each time a lock is freshly acquired (never when an acquire answers a held
   * ledger), with the PR's storage host; answers the unsubscribe. One that throws is logged, and
   * neither the acquisition nor another listener hears of it.
   */
  onAcquire(listener: (ledger: Ledger, host: string, change: ChangeRef) => void): () => void;
}

/** Where a change's ownership and review state live, and how its state is read and written. */
interface ChangeFiles {
  lock: string;
  owner: string;
  /** Makes the directory the files live in. */
  prepare(): void;
  /** Throws unless the owner file's path leads where it says, before each write of it. */
  confineOwner(): void;
  load(): ReviewState;
  /** Seeds `lastInteractionAt` on a state from before it existed (GitHub's recents order). */
  stampInteraction(state: ReviewState): void;
  save(state: ReviewState): void;
}

/** The key and the lock of the change `locator` names; null for one no locator can name. */
const lockOf = (locator: string): { key: ChangeKey; lock: string } | null => {
  const located = refFromLocator(locator);
  if (located !== null) {
    const { host, ref } = located;
    return {
      key: changeKey(githubChangeRef(host, ref)),
      lock: store.lockFileFor(`${ref.owner}/${ref.repo}`, ref.number, host),
    };
  }
  const local = parseLocalLocator(locator);
  if (local === null) return null;
  const { lock } = localChangeFiles(local.provider, local.name, local.number);
  requireCanonical(lock);
  return { key: changeKey({ kind: "local", locator, ...local }), lock };
};

/** `change`'s files: a GitHub PR's in `host`'s storage, a local change's in its namespace. */
const filesOf = (change: ChangeRef, repo: string, host: string): ChangeFiles => {
  if (change.kind === "github") {
    const number = change.ref.number;
    return {
      lock: store.lockFileFor(repo, number, host),
      owner: store.ownerFileFor(repo, number, host),
      prepare: () => mkdirSync(storageRoot("state", host), { recursive: true }),
      confineOwner: () => {},
      load: () => store.load(repo, number, host),
      // Writing the epoch touches the file: a state file from before
      // `lastInteractionAt` keeps its recents position from its mtime now.
      stampInteraction: (state) => {
        state.lastInteractionAt ??= store.currentInteractionStamp(repo, number, host);
      },
      save: (state) => store.save(repo, number, state, host),
    };
  }
  const files = localChangeFiles(change.provider, change.name, change.number);
  return {
    lock: files.lock,
    owner: files.owner,
    // Each path is checked to lead where it says before anything is made, locked, read or
    // written there: a link planted on the way would take the change's ownership elsewhere.
    prepare: () => {
      for (const path of [files.dir, files.lock, files.owner, files.state]) requireCanonical(path);
      ensureLocalChangeDir("state", change.provider, change.name, change.number);
    },
    confineOwner: () => {
      for (const path of [files.dir, files.owner]) requireCanonical(path);
    },
    load: () => {
      requireCanonical(files.state);
      return store.loadFile(files.state);
    },
    stampInteraction: () => {},
    save: (state) => {
      requireCanonical(files.state);
      store.saveFile(files.state, state);
    },
  };
};

/** Whether `error` is a file system error with `code`. */
const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

/**
 * Writes `text` to a file made new at `path` (`wx`), never through anything already there: a
 * regular file left by an earlier write that stopped is removed and made again; anything else
 * (a link, a directory) is refused.
 */
const writeNewFile = (path: string, text: string): void => {
  try {
    writeFileSync(path, text, { flag: "wx" });
  } catch (error) {
    if (!hasCode(error, "EEXIST") || !lstatSync(path).isFile()) throw error;
    rmSync(path);
    writeFileSync(path, text, { flag: "wx" });
  }
};

/** The owner file at `file`, as a process the lock refused reads it. */
const readOwner = (file: string): OwnerInfo | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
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
  change: ChangeRef;
  files: ChangeFiles;
  /** Set once a release started; resolves when the lock is closed. */
  releasing?: Promise<void>;
  /** Its release failed: the lock stays held, and its slot taken, until the process ends. */
  stuck?: boolean;
}

interface Window {
  streams: number;
  seq: number;
  prs: ReadonlySet<ChangeKey>;
  /** When the leases lapse once no stream is open; null while one is. */
  lapsesAt: number | null;
  /** Tells the listeners once they lapsed. */
  lapse: NodeJS.Timeout | undefined;
}

/** Whether a window's leases have lapsed at time `t`. */
const lapsed = (w: Window, t: number): boolean =>
  w.streams === 0 && (w.lapsesAt === null || t >= w.lapsesAt);

/** One acquisition's change, its key, its ledger's repo, its storage host (GitHub's only) and its files. */
interface Target {
  change: ChangeRef;
  key: ChangeKey;
  repo: string;
  host: string;
  files: ChangeFiles;
}

export const createPrOwners = ({
  budget = 32,
  leaseGraceMs = 60_000,
  now = Date.now,
  tryLock = realTryLock,
  info = () => ({ port: null, cwd: process.cwd() }),
  onRelease,
  onAcquire,
  operations,
  logName = changeName,
}: PrOwnersOptions = {}): PrOwners => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: held PR locks
  const held = new Map<ChangeKey, Held>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight PR ledger acquisitions
  const acquiring = new Map<ChangeKey, Promise<Ledger>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR window leases
  const windows = new Map<string, Window>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: listeners told that the leases changed
  const leaseListeners = new Set<() => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PR lock release listeners
  const releaseListeners = new Set<(ledger: Ledger, change: ChangeRef) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: listeners told that a PR's release starts
  const releasingListeners = new Set<(change: ChangeRef) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: what a PR's release waits for before its lock closes
  const unlockSteps = new Set<(change: ChangeRef) => Promise<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PRs whose lock is taken for one use, each until that is over
  const borrowed = new Map<ChangeKey, Promise<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PR lock acquire listeners
  const acquireListeners = new Set<(ledger: Ledger, host: string, change: ChangeRef) => void>();
  let port: number | null = null;
  /** Set by `closeAll`: no acquisition lands after it. */
  let closed = false;

  /** Runs `step` of a change that is held already: a failure is logged, and it stays held. */
  const whileHeld = (change: ChangeRef, what: string, step: () => void): void => {
    try {
      step();
    } catch (error) {
      try {
        console.error(`purr: ${what} of ${logName(change)} failed`, error);
      } catch {
        // Not even a log that cannot be written may undo what is held.
      }
    }
  };

  /** Throws when it can't be written: a refused second instance then names no owner. */
  const writeOwner = (files: ChangeFiles): void => {
    const { cwd, port: infoPort } = info();
    const owner: OwnerInfo = {
      host: hostname(),
      pid: process.pid,
      port: port ?? infoPort,
      cwd,
    };
    const file = files.owner;
    const temp = `${file}.${process.pid}.tmp`;
    let made = false;
    try {
      files.confineOwner();
      writeNewFile(temp, JSON.stringify(owner));
      made = true;
      renameSync(temp, file);
    } catch (error) {
      // Only a file made here is removed: whatever else stood at the temporary path is left as
      // it was.
      if (made) rmSync(temp, { force: true });
      throw error;
    }
  };

  /** Forgets windows whose leases have lapsed. */
  const prune = (): void => {
    const t = now();
    for (const [id, w] of windows) if (lapsed(w, t)) windows.delete(id);
  };

  const leasesChanged = (): void => {
    for (const listener of leaseListeners) listener();
  };

  /** Gives `w`, which has no stream, the time of grace from now on. */
  const startGrace = (id: string, w: Window): void => {
    w.lapsesAt = now() + leaseGraceMs;
    clearTimeout(w.lapse);
    w.lapse = setTimeout(() => {
      if (windows.get(id) === w) windows.delete(id);
      leasesChanged();
    }, leaseGraceMs);
    w.lapse.unref();
  };

  const newWindow = (): Window => ({
    streams: 0,
    seq: -1,
    prs: new Set(),
    lapsesAt: null,
    lapse: undefined,
  });

  const leased = (key: ChangeKey): boolean => {
    const t = now();
    for (const w of windows.values()) if (w.prs.has(key) && !lapsed(w, t)) return true;
    return false;
  };

  const release = (key: ChangeKey): Promise<void> => {
    const entry = held.get(key);
    if (!entry) return Promise.resolve();
    entry.releasing ??= (async () => {
      try {
        const drained = entry.ledger.close();
        for (const listener of releasingListeners) {
          whileHeld(entry.change, "announcing the release", () => listener(entry.change));
        }
        await drained;
        const steps = [...unlockSteps].map(async (step) => await step(entry.change));
        for (const result of await Promise.allSettled(steps)) {
          if (result.status === "rejected") {
            console.error(`purr: releasing ${logName(entry.change)} failed`, result.reason);
          }
        }
        // One that fails keeps none of the others from hearing of it.
        for (const told of [onRelease, ...releaseListeners]) {
          whileHeld(entry.change, "the release", () => told?.(entry.ledger, entry.change));
        }
        whileHeld(entry.change, "the release", () => clearTransactions(entry.ledger.key));
        // The owner file goes first: once the lock is free it names nobody.
        rmSync(entry.files.owner, { force: true });
        entry.lock.close();
        held.delete(key);
      } catch (error) {
        entry.stuck = true;
        throw new ReleaseFailedError(error);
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
   * `budget`. One that can't be let go keeps its slot, and the next idle one
   * goes. Throws OwnerBudgetError when nothing idle can make room.
   */
  const takeSlot = async (): Promise<void> => {
    for (;;) {
      const releasing = [...held.values()].flatMap((h) =>
        h.releasing && !h.stuck ? [h.releasing] : [],
      );
      if (held.size - releasing.length + reserved + 1 > budget) {
        // A PR with a request running (a build included: the session
        // manager holds one while it builds) is in use, not idle.
        const victim = [...held.entries()]
          .filter(([key, h]) => !h.releasing && h.ledger.admitted === 0 && !leased(key))
          .toSorted(([, a], [, b]) => a.lastUsed - b.lastUsed)[0];
        if (!victim) {
          throw new OwnerBudgetError(
            `purr has ${budget} PRs open across your purr windows; close a tab and try again. If that doesn't help, restart purr`,
          );
        }
        const [key, { change }] = victim;
        void release(key).catch((error: unknown) => {
          console.error(`purr: releasing ${logName(change)} failed`, error);
        });
        continue;
      }
      if (held.size + reserved + 1 <= budget) {
        reserved += 1;
        return;
      }
      // One that fails is `stuck` now: the next turn passes over it.
      await Promise.race(releasing).catch(() => {});
    }
  };

  const makeRoom = (): Promise<void> => {
    const turn = roomTurn.then(takeSlot);
    roomTurn = turn.catch(() => {});
    return turn;
  };

  const acquireNow = async (
    target: Target,
    prepare: AcquireOptions["prepare"],
  ): Promise<Ledger> => {
    const { key } = target;
    await held.get(key)?.releasing;
    await makeRoom();
    await borrowed.get(key);
    // The slot is given back the moment the lock is held (it then counts in
    // `held`), or when the acquisition fails.
    const slot = { taken: true };
    const giveBack = (): void => {
      if (!slot.taken) return;
      slot.taken = false;
      reserved -= 1;
    };
    try {
      return await lockAndLoad(target, giveBack, prepare);
    } finally {
      giveBack();
    }
  };

  /** With a slot taken: the lock, the state read under it, its raised epoch, the ledger. */
  const lockAndLoad = async (
    { change, key, repo, host, files }: Target,
    onHeld: () => void,
    prepare: AcquireOptions["prepare"],
  ): Promise<Ledger> => {
    if (closed) throw new NotOwnerError(change);
    files.prepare();
    const lock = await tryLock(files.lock);
    if (!lock) throw new OwnedElsewhereError(readOwner(files.owner));
    if (closed) {
      lock.close();
      throw new NotOwnerError(change);
    }
    let ledger: Ledger;
    let lastUsed = now();
    try {
      const state = files.load();
      files.stampInteraction(state);
      const epoch = (state.epoch ?? 0) + 1;
      state.epoch = epoch;
      files.save(state);
      ledger = createLedger({
        change,
        repo,
        number: change.kind === "github" ? change.ref.number : change.number,
        epoch,
        state,
        save: (_r, _p, s) => files.save(s),
        logName,
        onAdmit: () => {
          const entry = held.get(key);
          if (entry) entry.lastUsed = now();
          else lastUsed = now();
        },
        ...(operations === undefined ? {} : { operations }),
      });
      await prepare?.(ledger);
      if (closed) throw new NotOwnerError(change);
    } catch (error) {
      lock.close();
      throw error;
    }
    // From here on the ledger is served, so its lock stays: nothing below fails the acquisition.
    held.set(key, { ledger, lock, lastUsed, change, files });
    onHeld();
    whileHeld(change, "recording the owner", () => writeOwner(files));
    for (const listener of [...(onAcquire ? [onAcquire] : []), ...acquireListeners]) {
      whileHeld(change, "following the acquisition", () => listener(ledger, host, change));
    }
    return ledger;
  };

  /** The ledger for `target`, held or being acquired, or acquired now. */
  const acquireTarget = (
    target: Omit<Target, "files">,
    prepare: AcquireOptions["prepare"],
  ): Promise<Ledger> => {
    const { change, key } = target;
    if (closed) return Promise.reject(new NotOwnerError(change));
    const current = held.get(key);
    if (current && !current.releasing) {
      current.lastUsed = now();
      return Promise.resolve(current.ledger);
    }
    const running = acquiring.get(key);
    if (running) return running;
    const files = filesOf(change, target.repo, target.host);
    const work = acquireNow({ ...target, files }, prepare).finally(() => acquiring.delete(key));
    acquiring.set(key, work);
    return work;
  };

  const exclusively: PrOwners["exclusively"] = async (locator, use) => {
    const target = lockOf(locator);
    if (target === null) return false;
    const { key, lock: path } = target;
    for (;;) {
      if (closed) return false;
      const entry = held.get(key);
      // Its release failed, and its lock never closes: there is nothing to wait for.
      if (entry?.stuck) return false;
      if (entry && !entry.releasing) {
        const end = entry.ledger.admit();
        try {
          await use();
          return true;
        } finally {
          end();
        }
      }
      const underWay = entry?.releasing ?? acquiring.get(key) ?? borrowed.get(key);
      if (underWay === undefined) break;
      await Promise.allSettled([underWay]);
    }
    // Whoever opens the change here meanwhile waits, rather than find its lock taken.
    const over = Promise.withResolvers<void>();
    borrowed.set(key, over.promise);
    try {
      // Without the folder its lock would be in, nobody has it.
      const lock = existsSync(dirname(path)) ? await tryLock(path) : { close: () => {} };
      if (lock === null) return false;
      try {
        await use();
        return true;
      } finally {
        lock.close();
      }
    } finally {
      borrowed.delete(key);
      over.resolve();
    }
  };

  const getKey = (key: ChangeKey): Ledger | undefined => {
    const h = held.get(key);
    return h && !h.releasing ? h.ledger : undefined;
  };

  const addReleaseListener: PrOwners["onRelease"] = (listener) => {
    releaseListeners.add(listener);
    return () => void releaseListeners.delete(listener);
  };
  const addAcquireListener: PrOwners["onAcquire"] = (listener) => {
    acquireListeners.add(listener);
    return () => void acquireListeners.delete(listener);
  };

  const forHost = (named: string): HostOwners => {
    const host = normalizeHost(named);
    const keyOf = (ref: PrRef): ChangeKey => changeKey(githubChangeRef(host, ref));
    /** The PR `repo#number`, lowercased as a `PrRef` is: listeners are told it so. */
    const refOf = (repo: string, number: number): PrRef => {
      const [owner = "", name = ""] = repo.toLowerCase().split("/");
      return { owner, repo: name, number };
    };
    /** Runs `tell` with `change`'s ref when it is one of this host's PRs. */
    const ifOurs = (change: ChangeRef, tell: (ref: PrRef) => void): void => {
      if (change.kind === "github" && change.host === host) tell(change.ref);
    };
    return {
      acquire: (repo, number) => {
        const change = githubChangeRef(host, refOf(repo, number));
        return acquireTarget({ change, key: changeKey(change), repo, host }, undefined);
      },
      get: (repo, number) => getKey(keyOf(refOf(repo, number))),
      leased: (ref) => leased(keyOf(ref)),
      holds: (ref) => held.has(keyOf(ref)),
      release: (ref) => release(keyOf(ref)),
      releasing: () =>
        [...held.values()].flatMap(({ change, releasing }) =>
          releasing && change.kind === "github" && change.host === host ? [change.ref] : [],
        ),
      onAcquire: (listener) =>
        addAcquireListener((ledger, _host, change) =>
          ifOurs(change, (ref) => listener(ledger, ref)),
        ),
      onRelease: (listener) =>
        addReleaseListener((ledger, change) => ifOurs(change, (ref) => listener(ledger, ref))),
    };
  };

  return {
    forHost,
    acquireChange: (change, options = {}) =>
      acquireTarget(
        {
          change,
          key: changeKey(change),
          repo:
            change.kind === "github"
              ? `${change.ref.owner}/${change.ref.repo}`
              : `${change.display.owner}/${change.display.repo}`,
          // A PR's files are on the host its key names. A local change has none: its files are in
          // its namespace.
          host: change.kind === "github" ? change.host : "",
        },
        options.prepare,
      ),
    getChange: (change) => getKey(changeKey(change)),
    held: () => [...held.values()].map(({ change }) => changeName(change)),
    holds: (key) => held.has(key),
    connect: (window) => {
      prune();
      const w = windows.get(window) ?? newWindow();
      w.streams += 1;
      w.lapsesAt = null;
      clearTimeout(w.lapse);
      windows.set(window, w);
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        w.streams -= 1;
        if (w.streams === 0) startGrace(window, w);
      };
    },
    lease: (window, seq, prs) => {
      prune();
      const w = windows.get(window) ?? newWindow();
      if (seq <= w.seq) return false;
      w.seq = seq;
      w.prs = new Set(prs);
      // A window whose stream cannot connect (the browser's connection
      // limit) keeps its leases by sending presence: each update renews them.
      if (w.streams === 0) startGrace(window, w);
      windows.set(window, w);
      leasesChanged();
      return true;
    },
    windowLive: (window) => {
      const w = windows.get(window);
      return w !== undefined && !lapsed(w, now());
    },
    leased,
    leasedKeys: () => {
      const t = now();
      return new Set([...windows.values()].flatMap((w) => (lapsed(w, t) ? [] : [...w.prs])));
    },
    onLeases: (listener) => {
      leaseListeners.add(listener);
      return () => void leaseListeners.delete(listener);
    },
    release,
    closeAll: async () => {
      closed = true;
      for (const { lapse } of windows.values()) clearTimeout(lapse);
      await Promise.allSettled(acquiring.values());
      // One that fails keeps none of the others from being waited for: what the caller lets go of
      // next (its clones' protection) is still theirs until each is released.
      const releasing = [...held].map(async ([key, { change }]) => {
        try {
          await release(key);
        } catch (error) {
          console.error(`purr: releasing ${logName(change)} failed`, error);
        }
      });
      await Promise.all([...releasing, ...borrowed.values()]);
    },
    onRelease: addReleaseListener,
    onReleasing: (listener) => {
      releasingListeners.add(listener);
      return () => void releasingListeners.delete(listener);
    },
    beforeUnlock: (step) => {
      unlockSteps.add(step);
      return () => void unlockSteps.delete(step);
    },
    exclusively,
    onAcquire: addAcquireListener,
    setPort: (p) => {
      port = p;
      for (const { change, files } of held.values()) {
        whileHeld(change, "recording the owner", () => writeOwner(files));
      }
    },
  };
};
