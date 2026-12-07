// Implicit per-path pushes of purr's blob-keyed reviewed verdict onto
// GitHub's native "Viewed" checkboxes. The server fires this off a reviewed
// toggle's request path without awaiting it — a `gh` GraphQL round-trip must
// never delay that response. Failures are tracked per PR (`PrRef` key, see
// `sessions.refKey`) and retried the next time that PR's reviewed state
// changes, per the spec's "failures are non-blocking: toast + retry on next
// change" rule.
//
// Every path drives at most one push at a time (a per-path "chain"). A new
// intent for a path that already has a push in flight never dispatches a
// second, overlapping push — it just updates that path's latest intent and
// bumps its generation; the in-flight push's outcome is accepted only if no
// newer intent arrived while it was flying (checked by generation), and
// dispatch loops again with the newest intent until one settles with its
// generation still current. That is what keeps a fast mark-then-unmark of
// the same path from racing on GitHub (the older push landing after the
// newer one) and keeps a stale failure from resurrecting an already-
// superseded intent.

import type { GitHub } from "./github.ts";
import type { ProviderCapabilities, SyncStatusPayload } from "@purr/api-types";
import { changeOperationsFor } from "./providers/changeOperations.ts";
import type { GitHubChange } from "./providers/github/operations.ts";
import { registerAccountScoped, type DisposerScope } from "./cache.ts";
import {
  AccountChangedError,
  isSamePrincipal,
  type Account,
  type Principal,
} from "./account/account.ts";
import { withWriteLease } from "./writeLease.ts";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { viewedFile } from "./prFiles.ts";

/** One file's desired Viewed state, pushed because its head-status flipped. */
export interface ViewedChange {
  path: string;
  reviewed: boolean;
  principal?: Principal | null;
}

/** The change Viewed flags are pushed to, bound to its provider id, and its provider's column. */
export interface ViewedTarget {
  readonly change: GitHubChange & { readonly id: string };
  readonly capabilities: ProviderCapabilities;
}

/** Injectable so tests can record calls and simulate `gh` failures. */
export type ViewedPusher = (target: ViewedTarget, path: string, viewed: boolean) => Promise<void>;

/** Pushes through the change's own operations on `gh`, the client the push is written as. */
const operationsPusher =
  (gh: GitHub): ViewedPusher =>
  (target, path, viewed) =>
    changeOperationsFor(gh, target.change, target.capabilities).markViewed(path, viewed);

/** One path's chain: the intent actually being (or about to be) pushed, and its generation. */
interface PathState {
  /** Bumped every time a new intent supersedes whatever the active drive loop last read. */
  generation: number;
  /** The most recently requested reviewed state — what the drive loop will push next. */
  latest: boolean;
  /** Resolves once the chain has driven `latest` all the way to a settled, non-superseded push. */
  settled: Promise<void>;
  /** The latest state successfully pushed to GitHub, recorded only when the push lands and its generation is still current. */
  confirmed?: boolean;
  /** Principal known when this intent was queued (null if unverified/no identity known). */
  principal: Principal | null;
}

interface PrSyncState {
  /** Per-path chains, keyed by path. Never pruned (see the module-level note below). */
  paths: Map<string, PathState>;
  /** Paths with a queued-or-in-flight intent — i.e. any live chain, per the sync-status contract. */
  pending: Set<string>;
  /** path -> desired reviewed state, for paths whose last (non-superseded) push attempt failed. */
  failed: Map<string, boolean>;
  /** path -> desired reviewed state and intent owner, debounce-buffered but not yet dispatched (still "pending"). */
  buffered: Map<string, { reviewed: boolean; principal: Principal | null }>;
  /**
   * The options the CURRENT buffer's intents were queued under. A batch
   * never mixes session heads: a queue call arriving with a different
   * `sessionHeadOid` (the session was rebuilt mid-window) flushes the old
   * buffer first, so every intent is verified against the head its verdict
   * was actually computed from.
   */
  batchOptions: QueueViewedOptions | null;
  /** The trailing debounce timer for the buffered batch, when one is armed. */
  batchTimer: ReturnType<typeof setTimeout> | null;
  /** Resolves once the currently-buffered batch has been dispatched (or stale-dropped). */
  batchDone: { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } | null;
  /** In-flight batchDone currently being dispatched. */
  inFlightDone: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null;
  /**
   * Serializes batch dispatch (head verification + enqueue) per PR: batch
   * N+1's verification awaits batch N's ENQUEUE — not its pushes — so two
   * batches' verifications can never race their enqueues out of call order
   * (an older mark landing after a newer unmark would flip GitHub against
   * the user's final intent). Never rejects.
   */
  dispatchChain: Promise<void>;
  /**
   * Counts stale-dropped batches (GitHub's head no longer matched the
   * session's). `staleEpoch > reconciledEpoch` means a post-refresh
   * `syncViewed` reconciliation is owed; a settling push from before the
   * drop compares its dispatch-time epoch against this to keep its stale
   * failure out of the retry map.
   */
  staleEpoch: number;
  /** The highest `staleEpoch` a successful reconciliation has converged GitHub up to. */
  reconciledEpoch: number;
  /** True while a reconciliation is in flight, so a second refresh can't double-fire it. */
  reconciling: boolean;
  /**
   * Set when a direct switch to another signed-in identity dropped this PR's pushes (spec
   * §5: "Choose another" drops the deferred pushes): the identity the next refresh's
   * `syncViewed` is owed to. Unlike a stale skip, the PR did not change upstream, so it is
   * not reported as one.
   */
  owedTo: Principal | null;
  /** Set by `forget`: the PR's chains stop at their next turn instead of pushing again. */
  forgotten: boolean;
  /** The PR key this state belongs to, for its owed-sync record. */
  key: string;
  /**
   * The PR's owed-sync record as last read or written here: its owner and, per protected
   * path, the sequence number of the latest time it was protected (in memory only, so a
   * reconciliation retires just the protections that predate it). Null: nothing owed.
   */
  record: { owner: string; paths: Map<string, number> } | null;
  /** Whether the record has been read from disk into this state yet. */
  recordLoaded: boolean;
  /**
   * Raised each time this process lets the PR's ownership go (`released`): the record is read
   * again under the next ownership, and a settlement begun under an older one writes nothing.
   */
  ownership: number;
  /**
   * The ledger admissions the buffered batch holds (`QueueViewedOptions.admit`): the PR stays
   * owned until the batch is pushed, dropped, or owed on disk.
   */
  holds: (() => void)[];
  /** Each dispatched batch's admission release (idempotent), until the batch lets go. */
  letGos: Set<() => void>;
  /** path -> the `intentSeq` of the queue's latest decision for it (buffered or enqueued). */
  decidedAt: Map<string, number>;
}

/**
 * A PR's owed Viewed sync, kept next to its state file (`owner__repo__N.viewed.json`) so a
 * restart remembers it: which stored identity owes GitHub a sync for the PR, and which
 * paths' local reviewed state GitHub's Viewed flags must not overwrite until that sync has
 * happened. It holds no intended state and no head: what is sent is always decided from the
 * ledger at the current head, by the PR's reconciliation (`syncViewed`), never from here.
 *
 * Written only when a push waits (the identity cannot write yet) or fails; a confirmed
 * online identity whose pushes go out at once never touches it. A missing file (state from
 * before this record existed, or nothing owed) owes nothing. The name does not match
 * `state.SESSION_FILE`, so the session scan ignores it.
 *
 * Ownership: the record is created, rewritten and removed only while this process holds the
 * PR's ownership lock (`prOwners.ts`), the same rule as the state file; without it the disk is
 * left alone and the owner keeps the record. Within the process, the controller serving the PR
 * is the only writer: every write or removal happens synchronously from that controller's live
 * state for the PR, and one made after an await first checks that state is still current (not
 * forgotten, not replaced by an account change). No age ends a record: it keeps a local unmark
 * from being re-imported from GitHub. The storage sweep removes only a record whose PR state
 * file is gone.
 */
export interface OwedRecord {
  owner: string;
  paths: string[];
}

/** Where owed-sync records are read and written; injectable so tests can see every access. */
export interface OwedRecordFiles {
  read: (file: string) => OwedRecord | null;
  /** Replaces the whole record; null (or no paths) removes it. */
  write: (file: string, record: OwedRecord | null) => void;
}

/** What the file holds; a missing, unreadable or unknown-format file owes nothing. */
const readRecord = (file: string): OwedRecord | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("version" in parsed) ||
      parsed.version !== 2 ||
      !("owner" in parsed) ||
      typeof parsed.owner !== "string" ||
      !("paths" in parsed) ||
      !Array.isArray(parsed.paths)
    ) {
      return null;
    }
    const paths = parsed.paths.filter((path): path is string => typeof path === "string");
    return paths.length > 0 ? { owner: parsed.owner, paths } : null;
  } catch {
    return null;
  }
};

/** Writes the whole record: a temp file renamed over it, or removed when nothing is owed. */
const writeRecord = (file: string, record: OwedRecord | null): void => {
  if (record === null || record.paths.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 2, ...record }, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
};

const diskRecordFiles: OwedRecordFiles = { read: readRecord, write: writeRecord };

const CONCURRENCY = 3;

/** ~500ms: long enough to coalesce a fast mark-advance-mark flow, short enough to feel immediate. */
const DEFAULT_DEBOUNCE_MS = 500;

const defaultDebounceMs = (): number => {
  const raw = process.env.PURR_VIEWED_DEBOUNCE_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DEBOUNCE_MS;
};

export interface QueueViewedOptions {
  /** The head oid the session's verdicts were computed against. */
  sessionHeadOid: string;
  /** GitHub's CURRENT head oid — poller-fresh when possible, a direct `gh` call otherwise. */
  fetchHeadOid: () => Promise<string>;
  /**
   * Drops paths that are already `true` in `confirmed` without pending or
   * failed attempts. Used by the whitespace mode flip so it doesn't push
   * redundant `true`s; manual writes ignore this so a user's checkbox click
   * always corrects GitHub.
   */
  skipIfAlreadyPushed?: boolean;
  /** Injectable pusher, as on `pushViewedChanges`. */
  push?: ViewedPusher;
  /** The debounce window; injectable so tests don't wait out 500ms. */
  debounceMs?: number;
  /**
   * Admits the push on the PR's ledger, answering its end: called while the request still owns
   * the PR, ended once the batch is pushed, dropped, or owed on disk, so the PR's ownership is
   * not let go while a failure could still need writing to its owed-sync record. Throws
   * (the ledger is closing) to send the push unheld.
   */
  admit: () => () => void;
}

export interface ViewedSyncOptions {
  github?: GitHub;
  account?: Account;
  scope?: DisposerScope;
  recordFiles?: OwedRecordFiles;
  /**
   * Whether this process holds the PR's ownership lock (`PrOwners.holds`), by PR key: the
   * record is written or removed only then.
   */
  owns: (key: string) => boolean;
}

const isStale = (state: PrSyncState): boolean => state.staleEpoch > state.reconciledEpoch;

/** A post-refresh reconciliation is owed: a stale skip, or pushes an identity switch dropped. */
const owesReconcile = (state: PrSyncState): boolean => isStale(state) || state.owedTo !== null;

/**
 * Whether a switch to the signed-in identity `next` leaves `state` owing it a Viewed sync:
 * it dropped intents queued for a known, different identity, or `next` is already owed one.
 * `stop()` never asks on a sign-out, so whoever signs in later gets no bulk push (spec §5).
 */
const owedOnSwitch = (state: PrSyncState, next: Principal): boolean => {
  if (state.owedTo !== null) return isSamePrincipal(state.owedTo, next);
  const dropped = [
    ...[...state.pending].map((path) => state.paths.get(path)?.principal ?? null),
    ...[...state.buffered.values()].map((item) => item.principal),
  ];
  return dropped.some((owner) => owner !== null && !isSamePrincipal(owner, next));
};

/** Ends every ledger admission the PR's pushes hold, buffered or dispatched. */
const endAdmissions = (state: PrSyncState): void => {
  for (const end of state.holds.splice(0)) end();
  // Each batch's release removes itself from the set; deleting while iterating is safe.
  for (const letGo of state.letGos) letGo();
};

export const createViewedSync = (options: ViewedSyncOptions) => {
  const account = options.account ?? options.github?.account;
  const files = options.recordFiles ?? diskRecordFiles;
  const { owns } = options;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: viewed sync state by PR key
  const statesByKey = new Map<string, PrSyncState>();

  const currentOrLastKnownPrincipal = (): Principal | null => {
    if (!account) return null;
    const st = account.state();
    if (st.kind === "signed-in") return st.principal;
    return account.lastKnownPrincipal() ?? null;
  };

  const stateFor = (key: string): PrSyncState => {
    let state = statesByKey.get(key);
    if (!state) {
      state = {
        paths: new Map(),
        pending: new Set(),
        failed: new Map(),
        buffered: new Map(),
        batchOptions: null,
        batchTimer: null,
        batchDone: null,
        inFlightDone: null,
        dispatchChain: Promise.resolve(),
        staleEpoch: 0,
        reconciledEpoch: 0,
        reconciling: false,
        owedTo: null,
        forgotten: false,
        key,
        record: null,
        recordLoaded: false,
        ownership: 0,
        holds: [],
        letGos: new Set(),
        decidedAt: new Map(),
      };
      statesByKey.set(key, state);
    }
    return state;
  };

  /** The stored identity this controller writes as. */
  const ownUserId = (): string | null =>
    account?.storedUserId() ?? currentOrLastKnownPrincipal()?.userId ?? null;

  /** False once `state` was forgotten or replaced (an account change): it writes nothing more. */
  const isCurrent = (state: PrSyncState): boolean =>
    !state.forgotten && statesByKey.get(state.key) === state;

  let protectSeq = 0;
  /** Orders the queue's decisions, so a reconciliation can tell those made after it began. */
  let intentSeq = 0;

  const decide = (state: PrSyncState, path: string): void => {
    intentSeq += 1;
    state.decidedAt.set(path, intentSeq);
  };

  /**
   * From now on, whether the queue owns `path`'s decision for `key`: it holds one not yet
   * settled (buffered, verifying its head, or being pushed) or took one since this call. A
   * reconciliation leaves such a path to the queue, which sends the ledger's latest state, so
   * one path never gets two contradicting decisions.
   */
  const queueDecides = (key: string): ((path: string) => boolean) => {
    const since = intentSeq;
    return (path) => {
      const state = statesByKey.get(key);
      if (!state) return false;
      return (
        state.buffered.has(path) ||
        state.pending.has(path) ||
        (state.decidedAt.get(path) ?? 0) > since
      );
    };
  };

  const recordFile = (key: string): string | null =>
    account ? viewedFile(account.host().host, key) : null;

  /** Creates, replaces or removes the PR's record on disk, only while this process owns the PR. */
  const writeOwned = (key: string, file: string, record: OwedRecord | null): void => {
    if (!owns(key)) return;
    files.write(file, record);
  };

  /**
   * Reads the PR's record into `state` once. A record owed by an identity no longer stored is
   * removed: nobody can sync it, and the local decision simply stands.
   */
  const loadRecord = (state: PrSyncState): void => {
    if (state.recordLoaded) return;
    state.recordLoaded = true;
    const file = recordFile(state.key);
    if (!file) return;
    const read = files.read(file);
    if (!read) return;
    if (!account?.identities().some((identity) => identity.userId === read.owner)) {
      try {
        writeOwned(state.key, file, null);
      } catch {
        // Best effort: the next load tries again
      }
      return;
    }
    state.record = { owner: read.owner, paths: new Map(read.paths.map((path) => [path, 0])) };
  };

  /** Writes `state`'s record as it is in memory. Best effort: a failed write keeps memory. */
  const persistRecord = (state: PrSyncState): void => {
    const file = recordFile(state.key);
    if (!file) return;
    const record = state.record;
    try {
      writeOwned(
        state.key,
        file,
        record && record.paths.size > 0
          ? { owner: record.owner, paths: [...record.paths.keys()] }
          : null,
      );
    } catch {
      // Best effort
    }
  };

  /**
   * `path`'s push could not go out now (it waits, or failed): `principal` owes GitHub a sync
   * for the PR, and an import leaves the path's local state alone until it happens. A
   * record owed by another identity is replaced: the PR now syncs as this one.
   */
  const protect = (state: PrSyncState, path: string, principal: Principal | null): void => {
    if (!account || principal === null || !isCurrent(state)) return;
    if (!account.identities().some((identity) => identity.userId === principal.userId)) return;
    loadRecord(state);
    protectSeq += 1;
    if (state.record?.owner === principal.userId) {
      const had = state.record.paths.has(path);
      state.record.paths.set(path, protectSeq);
      if (had) return;
    } else {
      state.record = { owner: principal.userId, paths: new Map([[path, protectSeq]]) };
    }
    persistRecord(state);
  };

  /**
   * `path`'s latest intent reached GitHub as `principal`: its protection is no longer owed. A
   * push begun under an earlier ownership (`ownership`) settles nothing under a later one.
   */
  const settlePath = (
    state: PrSyncState,
    path: string,
    principal: Principal | null,
    ownership: number,
  ): void => {
    const record = state.record;
    if (!record?.paths.has(path) || !isCurrent(state) || state.ownership !== ownership) return;
    if (principal !== null && record.owner !== principal.userId) return;
    record.paths.delete(path);
    if (record.paths.size === 0) state.record = null;
    persistRecord(state);
  };

  /**
   * A push skipped because the account is now signed in as another identity drops the sync
   * its owner owed here, on disk too (the switch rule). Skipped for another reason (signed
   * out, stopped), it stays owed.
   */
  const dropIfSwitched = (state: PrSyncState, owner: Principal | null, ownership: number): void => {
    const st = account?.state();
    if (owner === null || st?.kind !== "signed-in" || isSamePrincipal(st.principal, owner)) return;
    if (state.record?.owner !== owner.userId || !isCurrent(state)) return;
    if (state.ownership !== ownership) return;
    state.record = null;
    persistRecord(state);
  };

  /** The PR's record names this controller's identity as the one owing a sync. */
  const ownsRecord = (state: PrSyncState): boolean =>
    state.record !== null && state.record.owner === ownUserId();

  /**
   * The record owes a reconciliation: it is this identity's, and a protected path has no live
   * push of its own (a live push settles its path when it lands).
   */
  const owesRecordSync = (state: PrSyncState): boolean =>
    ownsRecord(state) && [...state.record!.paths.keys()].some((path) => !state.pending.has(path));

  /** True when a push asked for now would wait (unverified, or the source unconfirmed). */
  const wouldDefer = (): boolean =>
    account !== undefined && !(account.canWrite() && account.confirmed());

  let slotGen = 0;
  let activePushes = 0;
  const pushWaiters: {
    state: PrSyncState;
    resolve: (gen: number) => void;
    reject: (err: Error) => void;
  }[] = [];

  const acquireSlot = (state: PrSyncState): Promise<number> => {
    if (activePushes < CONCURRENCY) {
      activePushes++;
      return Promise.resolve(slotGen);
    }
    const promise = new Promise<number>((resolve, reject) =>
      pushWaiters.push({ state, resolve, reject }),
    );
    promise.catch(() => {});
    return promise;
  };

  const releaseSlot = (gen: number): void => {
    if (gen !== slotGen) {
      // The push was acquired in a previous generation before stop();
      // do not decrement the current generation's active counter.
      return;
    }
    const next = pushWaiters.shift();
    if (next) next.resolve(slotGen);
    else activePushes--;
  };

  const drive = async (
    state: PrSyncState,
    target: ViewedTarget,
    path: string,
    pathState: PathState,
    push: ViewedPusher,
  ): Promise<void> => {
    for (;;) {
      if (state.forgotten) return;
      const generation = pathState.generation;
      const intent = pathState.latest;
      const epoch = state.staleEpoch;
      const intentPrincipal = pathState.principal;
      const ownership = state.ownership;
      const slot = await acquireSlot(state);
      try {
        if (account && options.github) {
          const ok = await withWriteLease(account, options.github, intentPrincipal, async (gh) => {
            // The lease may have waited (for confirmation, say) past a `forget`: a dropped
            // PR's push stays dropped.
            if (state.forgotten) return false;
            const pusher = push === defaultPusher ? operationsPusher(gh) : push;
            await pusher(target, path, intent);
            return true;
          });
          if (!ok) {
            state.pending.delete(path);
            dropIfSwitched(state, intentPrincipal, ownership);
            return;
          }
        } else if (account) {
          if (account.state().kind === "unverified") {
            await account.whenWritable();
          }
          if (state.forgotten || !account.canWrite()) {
            state.pending.delete(path);
            return;
          }
          const cur = account.state();
          const currentPrincipal = cur.kind === "signed-in" ? cur.principal : null;
          if (intentPrincipal !== null && !isSamePrincipal(intentPrincipal, currentPrincipal)) {
            state.pending.delete(path);
            dropIfSwitched(state, intentPrincipal, ownership);
            return;
          }
          await push(target, path, intent);
        } else {
          await push(target, path, intent);
        }
        if (pathState.generation === generation) {
          state.failed.delete(path);
          pathState.confirmed = intent;
          settlePath(state, path, intentPrincipal, ownership);
        }
      } catch (err: unknown) {
        if (err instanceof AccountChangedError || (account && !account.canWrite())) {
          state.pending.delete(path);
          return;
        }
        if (
          pathState.generation === generation &&
          state.staleEpoch === epoch &&
          state.ownership === ownership
        ) {
          state.failed.set(path, intent);
          protect(state, path, intentPrincipal);
        }
      } finally {
        releaseSlot(slot);
      }
      if (pathState.generation === generation) {
        state.pending.delete(path);
        return;
      }
    }
  };

  const enqueue = (
    state: PrSyncState,
    target: ViewedTarget,
    path: string,
    reviewed: boolean,
    push: ViewedPusher,
    principal: Principal | null = currentOrLastKnownPrincipal(),
  ): Promise<void> => {
    const existing = state.paths.get(path);
    decide(state, path);
    // A push that will wait is recorded first: a restart before it is sent must not let
    // GitHub's older Viewed flag overwrite the reviewer's decision.
    if (wouldDefer()) protect(state, path, principal);
    if (existing) {
      existing.generation += 1;
      existing.latest = reviewed;
      existing.principal = principal;
      if (state.pending.has(path)) return existing.settled;
    }
    const pathState: PathState = existing ?? {
      generation: 0,
      latest: reviewed,
      settled: Promise.resolve(),
      principal,
    };
    state.paths.set(path, pathState);
    state.pending.add(path);
    state.failed.delete(path);
    pathState.settled = drive(state, target, path, pathState, push);
    return pathState.settled;
  };

  const defaultPusher: ViewedPusher | undefined = options.github
    ? operationsPusher(options.github)
    : undefined;

  const pushViewedChanges = async (
    key: string,
    target: ViewedTarget,
    changes: ViewedChange[],
    push: ViewedPusher | undefined = defaultPusher,
  ): Promise<void> => {
    if (!push) {
      throw new Error("pushViewedChanges requires a ViewedPusher or configured GitHub client");
    }
    const state = stateFor(key);
    const changedPaths = new Set(changes.map((change) => change.path));
    const waits: Promise<void>[] = [];
    for (const [path, reviewed] of state.failed) {
      if (!changedPaths.has(path)) {
        const principal = state.paths.get(path)?.principal ?? currentOrLastKnownPrincipal();
        waits.push(enqueue(state, target, path, reviewed, push, principal));
      }
    }
    for (const { path, reviewed, principal } of changes) {
      waits.push(
        enqueue(state, target, path, reviewed, push, principal ?? currentOrLastKnownPrincipal()),
      );
    }
    await Promise.all(waits);
  };

  const dispatchBatch = async (
    state: PrSyncState,
    key: string,
    target: ViewedTarget,
    batchOpts: QueueViewedOptions,
  ): Promise<void> => {
    state.batchTimer = null;
    const batch = [...state.buffered].map(([path, item]) => ({
      path,
      reviewed: item.reviewed,
      principal: item.principal,
    }));
    state.buffered.clear();
    state.batchOptions = null;
    const holds = state.holds;
    state.holds = [];
    const letGo = (): void => {
      state.letGos.delete(letGo);
      for (const end of holds.splice(0)) end();
    };
    state.letGos.add(letGo);
    const done = state.batchDone;
    state.batchDone = null;
    state.inFlightDone = done;
    let settled: Promise<void> | undefined;
    const link = state.dispatchChain.then(async () => {
      let headMatches = true;
      try {
        headMatches = (await batchOpts.fetchHeadOid()) === batchOpts.sessionHeadOid;
      } catch {
        // Unverifiable (gh offline/rate-limited): push anyway
      }
      if (state.forgotten) return;
      if (headMatches) {
        settled = pushViewedChanges(key, target, batch, batchOpts.push);
        // A push that waits (unconfirmed, unverified) was owed on disk as it was queued: the
        // PR need not stay owned while it waits.
        if (wouldDefer()) letGo();
      } else {
        state.failed.clear();
        for (const pState of state.paths.values()) pState.confirmed = undefined;
        state.staleEpoch += 1;
      }
    });
    state.dispatchChain = link;
    try {
      await link;
      if (settled) await settled;
    } finally {
      letGo();
    }
    state.inFlightDone = null;
    done?.resolve();
  };

  const queueViewedChanges = (
    key: string,
    target: ViewedTarget,
    changes: ViewedChange[],
    opts: QueueViewedOptions,
  ): Promise<void> => {
    const state = stateFor(key);
    if (state.batchOptions && state.batchOptions.sessionHeadOid !== opts.sessionHeadOid) {
      if (state.batchTimer) clearTimeout(state.batchTimer);
      void dispatchBatch(state, key, target, state.batchOptions);
    }
    const principal = currentOrLastKnownPrincipal();
    for (const { path, reviewed } of changes) {
      if (opts.skipIfAlreadyPushed && reviewed) {
        const pathState = state.paths.get(path);
        if (
          pathState &&
          pathState.confirmed === true &&
          !state.pending.has(path) &&
          !state.failed.has(path)
        ) {
          continue;
        }
      }
      state.buffered.set(path, { reviewed, principal });
      decide(state, path);
    }
    state.batchOptions = opts;
    if (wouldDefer()) {
      // The push will wait (unconfirmed, unverified): owed on disk now, while the request owns
      // the PR, so a shutdown inside the debounce window does not lose the decision.
      for (const { path } of changes) {
        if (state.buffered.has(path)) protect(state, path, principal);
      }
    } else {
      try {
        state.holds.push(opts.admit());
      } catch {
        // The PR's ledger is closing: the push goes out unheld
      }
    }
    if (!state.batchDone) {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((r, rj) => {
        resolve = r;
        reject = rj;
      });
      promise.catch(() => {});
      state.batchDone = { promise, resolve, reject };
    }
    if (state.batchTimer) clearTimeout(state.batchTimer);
    state.batchTimer = setTimeout(() => {
      void dispatchBatch(state, key, target, opts);
    }, opts.debounceMs ?? defaultDebounceMs());
    return state.batchDone.promise;
  };

  const syncStatus = (key: string): SyncStatusPayload => {
    const state = statesByKey.get(key);
    return state
      ? {
          pending: [
            ...new Set([
              ...state.pending,
              ...state.buffered.keys(),
              ...[...(state.record?.paths.keys() ?? [])].filter((path) => !state.failed.has(path)),
            ]),
          ],
          failed: [...state.failed.keys()],
          staleSkipped: isStale(state),
          staleEpoch: state.staleEpoch,
        }
      : { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 };
  };

  const needsReconcile = (key: string): boolean => {
    const state = statesByKey.get(key);
    return state ? owesReconcile(state) || owesRecordSync(state) : false;
  };

  /**
   * Whether an import of GitHub's Viewed flags must leave `path`'s local state alone: an
   * unmark not yet on GitHub, or a path the PR's owed-sync record protects.
   */
  const keepsLocalDecision = (key: string, path: string): boolean => {
    const state = statesByKey.get(key);
    if (!state) return false;
    if (state.buffered.get(path)?.reviewed === false) return true;
    if (state.failed.get(path) === false) return true;
    if (state.pending.has(path) && state.paths.get(path)?.latest === false) return true;
    if (state.record?.paths.has(path)) return true;
    return false;
  };

  /** Reads `key`'s owed-sync record, before anything imports GitHub's Viewed flags for it. */
  const loadOwed = (key: string): void => {
    if (!account) return;
    loadRecord(stateFor(key));
  };

  /** `reconcile` answering `skipped` sent nothing (no writable lease), so everything stays owed. */
  const reconcileAfterRefresh = async (
    key: string,
    reconcile: () => Promise<{ skipped?: boolean } | void>,
  ): Promise<void> => {
    const state = statesByKey.get(key);
    if (!state || !(owesReconcile(state) || owesRecordSync(state)) || state.reconciling) return;
    const epoch = state.staleEpoch;
    const ownership = state.ownership;
    // The protections this reconciliation settles: one added or renewed while it runs stays.
    const owner = ownsRecord(state) ? state.record!.owner : null;
    const settles = new Map(owner !== null ? state.record!.paths : []);
    // A path the queue decides meanwhile is left to it, so its protection stays until it lands.
    const leftToQueue = queueDecides(key);
    state.reconciling = true;
    try {
      const result = await reconcile();
      if (!result?.skipped) {
        state.reconciledEpoch = Math.max(state.reconciledEpoch, epoch);
        // Only `stop()` sets it, on a fresh state, so no newer drop can be lost here.
        state.owedTo = null;
        const record = state.record;
        if (
          owner !== null &&
          record?.owner === owner &&
          isCurrent(state) &&
          state.ownership === ownership
        ) {
          for (const [path, seq] of settles) {
            if (record.paths.get(path) === seq && !leftToQueue(path)) record.paths.delete(path);
          }
          if (record.paths.size === 0) state.record = null;
          persistRecord(state);
        }
      }
    } catch {
      // Everything stays owed
    } finally {
      state.reconciling = false;
    }
  };

  /**
   * Settles the PR's owed-sync record when this controller's identity owes it: once GitHub's
   * head is the session's (the same head gate as a queued batch; an unverifiable head waits),
   * the PR's ordinary reconciliation runs, deciding every push from the current ledger.
   */
  const settleOwed = async (
    key: string,
    opts: {
      sessionHeadOid: string;
      fetchHeadOid: () => Promise<string>;
      reconcile: () => Promise<{ skipped?: boolean } | void>;
    },
  ): Promise<void> => {
    const state = statesByKey.get(key);
    if (!state || !owesRecordSync(state)) return;
    let head: string;
    try {
      head = await opts.fetchHeadOid();
    } catch {
      return;
    }
    if (head !== opts.sessionHeadOid || !isCurrent(state)) return;
    await reconcileAfterRefresh(key, opts.reconcile);
  };

  /**
   * Drops every queued and in-flight push (an account change: the old identity's lease can
   * no longer send them). On a direct switch to another identity, a PR whose pushes were
   * dropped owes the next refresh a Viewed sync for that identity; its marks stay in local
   * reading progress (spec §5). Runs twice per change (the scoped reset, then the server's
   * onChange); the second run keeps what the first marked.
   */
  const stop = (): void => {
    slotGen++;
    const st = account?.state();
    const next = st?.kind === "signed-in" ? st.principal : null;
    const owed: string[] = [];
    for (const [key, state] of statesByKey) {
      if (next !== null && owedOnSwitch(state, next)) owed.push(key);
      // A switch to another identity drops the sync another identity owes here, on disk too;
      // a stop that keeps the identity (shutdown, a new credential) leaves it owed.
      if (next !== null && state.record !== null && state.record.owner !== next.userId) {
        state.record = null;
        persistRecord(state);
      }
      if (state.batchTimer) {
        clearTimeout(state.batchTimer);
        state.batchTimer = null;
      }
      endAdmissions(state);
      state.batchDone?.reject(new AccountChangedError("account changed"));
      state.batchDone = null;
      state.inFlightDone?.reject(new AccountChangedError("account changed"));
      state.inFlightDone = null;
    }
    for (const waiter of pushWaiters) {
      waiter.reject(new AccountChangedError("account changed"));
    }
    pushWaiters.length = 0;
    statesByKey.clear();
    activePushes = 0;
    if (next !== null) for (const key of owed) stateFor(key).owedTo = next;
  };

  /**
   * Drops one PR's queued and in-flight pushes (it moved to another identity): their waiters
   * reject with `AccountChangedError`, a push already sent settles, and its chain stops there.
   * A sync this identity owes for the PR leaves its record too; a write still in flight finds
   * the state forgotten and records nothing. Other PRs' pushes are left alone.
   */
  const forget = (key: string): void => {
    const own = ownUserId();
    const state = statesByKey.get(key);
    const file = recordFile(key);
    if (own !== null && file) {
      if (state) loadRecord(state);
      const owner = state ? state.record?.owner : files.read(file)?.owner;
      if (owner === own) {
        if (state) state.record = null;
        try {
          writeOwned(key, file, null);
        } catch {
          // Best effort
        }
      }
    }
    if (!state) return;
    statesByKey.delete(key);
    state.forgotten = true;
    if (state.batchTimer) {
      clearTimeout(state.batchTimer);
      state.batchTimer = null;
    }
    endAdmissions(state);
    state.batchDone?.reject(new AccountChangedError("account changed"));
    state.batchDone = null;
    state.inFlightDone?.reject(new AccountChangedError("account changed"));
    state.inFlightDone = null;
    for (let i = pushWaiters.length - 1; i >= 0; i--) {
      const waiter = pushWaiters[i]!;
      if (waiter.state !== state) continue;
      pushWaiters.splice(i, 1);
      waiter.reject(new AccountChangedError("account changed"));
    }
  };

  /**
   * This process let the PR's ownership go (its lock is being released): the record in memory
   * may no longer be what is on disk, as another process may own the PR next. It is read again
   * under the next ownership, and work begun before now writes nothing. Failed pushes and idle
   * paths' retry intents go too: under the next ownership, owed work comes only from the record
   * read again from disk.
   */
  const released = (key: string): void => {
    const state = statesByKey.get(key);
    if (!state) return;
    endAdmissions(state);
    state.record = null;
    state.recordLoaded = false;
    state.ownership += 1;
    state.failed.clear();
    for (const path of state.paths.keys()) {
      if (!state.pending.has(path)) state.paths.delete(path);
    }
  };

  const resetForTests = (): void => {
    for (const state of statesByKey.values()) {
      if (state.record === null) continue;
      state.record = null;
      persistRecord(state);
    }
    stop();
    statesByKey.clear();
  };

  if (account && options.scope) {
    registerAccountScoped(account, options.scope, {
      name: "viewedSync",
      reset: stop,
    });
  }

  const recordConfirmed = (key: string, path: string, viewed: boolean): void => {
    const state = stateFor(key);
    const pathState = state.paths.get(path);
    if (pathState) {
      pathState.confirmed = viewed;
    } else {
      state.paths.set(path, {
        generation: 0,
        latest: viewed,
        settled: Promise.resolve(),
        confirmed: viewed,
        principal: null,
      });
    }
  };

  const willOweOnSwitch = (key: string, next: Principal): boolean => {
    const state = statesByKey.get(key);
    return state !== undefined && owedOnSwitch(state, next);
  };

  const markOwed = (key: string, next: Principal): void => {
    stateFor(key).owedTo = next;
  };

  return {
    syncStatus,
    pushViewedChanges,
    queueViewedChanges,
    needsReconcile,
    keepsLocalDecision,
    loadOwed,
    reconcileAfterRefresh,
    queueDecides,
    settleOwed,
    stop,
    forget,
    willOweOnSwitch,
    markOwed,
    released,
    recordConfirmed,
    resetForTests,
  };
};

export type ViewedSync = ReturnType<typeof createViewedSync>;

// No account: it keeps no owed-sync records at all.
export const defaultViewedSync = createViewedSync({ owns: () => false });

export const syncStatus = (key: string): SyncStatusPayload => defaultViewedSync.syncStatus(key);

export const pushViewedChanges = (
  key: string,
  target: ViewedTarget,
  changes: ViewedChange[],
  push?: ViewedPusher,
): Promise<void> => defaultViewedSync.pushViewedChanges(key, target, changes, push);

export const queueViewedChanges = (
  key: string,
  target: ViewedTarget,
  changes: ViewedChange[],
  options: QueueViewedOptions,
): Promise<void> => defaultViewedSync.queueViewedChanges(key, target, changes, options);

export const needsReconcile = (key: string): boolean => defaultViewedSync.needsReconcile(key);

export const keepsLocalDecision = (key: string, path: string): boolean =>
  defaultViewedSync.keepsLocalDecision(key, path);

export const loadOwed = (key: string): void => defaultViewedSync.loadOwed(key);

export const settleOwed = (
  key: string,
  opts: Parameters<ViewedSync["settleOwed"]>[1],
): Promise<void> => defaultViewedSync.settleOwed(key, opts);

export const reconcileAfterRefresh = (
  key: string,
  reconcile: () => Promise<{ skipped?: boolean } | void>,
): Promise<void> => defaultViewedSync.reconcileAfterRefresh(key, reconcile);

export const queueDecides = (key: string): ((path: string) => boolean) =>
  defaultViewedSync.queueDecides(key);

export const stop = (): void => defaultViewedSync.stop();

export const recordConfirmed = (key: string, path: string, viewed: boolean): void =>
  defaultViewedSync.recordConfirmed(key, path, viewed);

export const resetForTests = (): void => defaultViewedSync.resetForTests();
