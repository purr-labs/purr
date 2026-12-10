import { isWriteRefusalCode, newOperationId, prApiPath } from "@purr/api-types";
import { create } from "zustand";
import type { PrLocated } from "@purr/api-types";
import type { LedgerStamp, OperationStatus, WriteReceipt, WriteRefusalCode } from "@purr/api-types";
import {
  ApiError,
  OfflineError,
  api,
  captureWriteBinding,
  post,
  type WriteBinding,
} from "../api.ts";
import { toast } from "../store.ts";
import { epochOf, onOwnerChange, seeEpoch } from "./reviewOwners.ts";
import { needAll } from "./reviewDemand.ts";

import type { PendingReview } from "./pendingReview.ts";

export interface QueuedWrite<R> {
  /** The intent shown until the write settles. */
  intent: PendingReview;
  /**
   * The request: POSTs with `?op=<id>&epoch=<n>` and answers the parsed body. A send that
   * awaits anything before it posts calls `stillBound` after that wait: it throws, and nothing is
   * sent, once the PR acts as another identity than the one it was queued as.
   */
  send: (op: string, epoch: number, stillBound: () => void) => Promise<R>;
  /** The write's answer (or a committed error / lookup) as a layer; called in queue order. */
  landed: (outcome: LandedOutcome<R>) => void | Promise<void>;
}

export type WriteOutcome<R> =
  | { kind: "answered"; answer: R } // has committed, at, epoch
  // A committed error or lookup: `epoch` the ownership's, `receipt` what it recorded.
  | { kind: "committed"; epoch: number; receipt: WriteReceipt }
  // Stale, blocked, invalid, refused id; `error` is the server's own answer, when there was one.
  | { kind: "refused"; reason: string; code?: string; error?: unknown }
  | { kind: "owner"; epoch: number | null } // stale_epoch / owner_changed
  // It may have been applied and nothing can tell: the user decides, nothing resends it.
  | { kind: "indeterminate" }
  // The change has a write it could not settle: the PR's writes hold until it is recovered.
  | { kind: "recovering"; op: string; epoch: number };

/** What a write lands as: a recovering write is held until its recovery settles it. */
export type LandedOutcome<R> = Exclude<WriteOutcome<R>, { kind: "recovering" }>;

/** A write's operation id and the owner epoch it is sent under. */
export interface Operation {
  op: string;
  epoch: number;
}

/** `url` naming a write's operation: what the server registers, answers duplicates from and looks up. */
export const withOperation = (url: string, { op, epoch }: Operation): string =>
  `${url}${url.includes("?") ? "&" : "?"}op=${encodeURIComponent(op)}&epoch=${epoch}`;

/** What a write that could not be settled says, in place of a failure's "X failed: …". */
export class WriteNotSettledError extends Error {}

/** The change's state was moved and could not be read again in three tries. */
export const CHANGE_STALE_TEXT = "Couldn't read the change again; try again";
/** A write whose PR another owner took over meanwhile: offered again, never resent. */
export const REOPENED_TEXT = "This change was reopened; send again?";
/** The PR is owned by another purr process: nothing was sent. */
export const OWNED_ELSEWHERE_TEXT = "This PR is open in another purr window";
/** A held write whose PR now acts as another identity: offered again, never sent as it. */
const REBOUND_TEXT = "This change now acts as another account; send it again";
/** What a write dropped by an account reset lands as. */
const ACCOUNT_CHANGED_TEXT = "Account changed — pending review actions were dropped";
/** The write indicator while a change is recovered. */
export const RECOVERING_TEXT =
  "Not saved yet: purr is recovering this change. Your edits are kept.";

interface QueueItem<R> {
  write: QueuedWrite<R>;
  resolve: (outcome: LandedOutcome<R>) => void;
  reject: (error: unknown) => void;
  /** The PR's binding when it was queued: a held item is sent only under it. */
  binding: WriteBinding;
  /** Whether it waited on the PR's hold. */
  held: boolean;
  /** Whether it was handed to fetch: an account reset then leaves it its own outcome. */
  dispatched: boolean;
}

const BACKOFF = [1000, 2000, 5000, 10000, 30000];
/** The waits before each resend of a write the change refused as stale; three resends in all. */
const STALE_RESENDS = [1000, 2000, 5000];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const prKeyStr = ({ locator }: PrLocated): string => locator;

const queues = new Map<string, QueueItem<unknown>[]>();
/** Each queue's PR as enqueued, so a reset can ask whether it owns the queue by the PR's key. */
const queueRefs = new Map<string, PrLocated>();
const activeDrains = new Set<string>();
const landedRunningPrs = new Set<string>();
/**
 * Bumped by `resetReviewQueue`. A drain or lookup started before a reset
 * finds a different value after its next await and stops there, so no
 * retry it had scheduled fires into whatever runs after the reset.
 */
let generation = 0;
/** The same, per queue: bumped when one PR's queue is dropped by its own account reset. */
const prGenerations = new Map<string, number>();

/** What a drain or lookup of the queue `key` captures when it starts. */
const stampOf = (key: string): string => `${generation}:${prGenerations.get(key) ?? 0}`;

/** Thrown inside a lookup that outlived a reset; its drain stops quietly. */
class QueueReset extends Error {}

/** Thrown before a send whose PR no longer acts as the binding the write started under. */
class Rebound extends Error {}

const useWaitingStore = create<{
  waiting: ReadonlySet<string>;
  recovering: ReadonlySet<string>;
}>(() => ({
  waiting: new Set(),
  recovering: new Set(),
}));

const setRecovering = (key: string, isRecovering: boolean): void => {
  useWaitingStore.setState((s) => {
    if (s.recovering.has(key) === isRecovering) return s;
    const next = new Set(s.recovering);
    if (isRecovering) next.add(key);
    else next.delete(key);
    return { recovering: next };
  });
};

/** Whether the PR's writes are held while its change is recovered. */
export const useRecovering = (pr: PrLocated | null): boolean =>
  useWaitingStore((s) => (pr ? s.recovering.has(prKeyStr(pr)) : false));

export const setWaitingForServer = (pr: PrLocated, isWaiting: boolean): void => {
  const key = prKeyStr(pr);
  useWaitingStore.setState((s) => {
    const has = s.waiting.has(key);
    if (has === isWaiting) return s;
    const next = new Set(s.waiting);
    if (isWaiting) next.add(key);
    else next.delete(key);
    return { waiting: next };
  });
};

export const isWaitingForServer = (pr: PrLocated | null): boolean =>
  pr ? useWaitingStore.getState().waiting.has(prKeyStr(pr)) : false;

export const useWaitingForServer = (pr: PrLocated | null): boolean =>
  useWaitingStore((s) => (pr ? s.waiting.has(prKeyStr(pr)) : false));

/** Whether a write of the PR is out or waiting (instant Undo needs none). */
export const busy = (pr: PrLocated): boolean => {
  const key = prKeyStr(pr);
  const queue = queues.get(key);
  if (!queue || queue.length === 0) return false;
  if (queue.length > 1) return true;
  return !landedRunningPrs.has(key);
};

/**
 * What a lookup's answer proves: `pending` to ask again; undefined for an answer that names no
 * known status, which is no answer.
 */
const lookedUp = (
  res: OperationStatus,
  op: string,
  epoch: number,
): WriteOutcome<never> | "pending" | undefined => {
  switch (res.status) {
    case "pending":
      return "pending";
    case "committed":
      return { kind: "committed", epoch, receipt: res.receipt };
    case "refused":
      return { kind: "refused", reason: "refused by server" };
    // `unknown-owner`: another owner, and no receipt of the operation. That is not knowing,
    // never "it did not run", as an expired receipt reads the same.
    case "unknown":
    case "unknown-owner":
      return { kind: "indeterminate" };
    case "recovery-required":
      return { kind: "recovering", op, epoch };
    default:
      return undefined;
  }
};

/**
 * Looks a sent operation up until its receipt settles it. Its answer stands whatever happens to
 * the PR meanwhile: an account reset of the PR (`dropQueuedIntents`) never drops a write already
 * sent, so only a reset of every queue stops the lookup.
 */
const lookupOperation = async (
  pr: PrLocated,
  op: string,
  epoch: number,
): Promise<WriteOutcome<never>> => {
  const started = generation;
  const stillCurrent = (): void => {
    if (started !== generation) throw new QueueReset();
  };
  let failures = 0;
  for (;;) {
    let res: OperationStatus | undefined;
    try {
      const url = `${prApiPath(pr)}/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`;
      res = await api<OperationStatus>(url);
    } catch {
      res = undefined;
    }
    stillCurrent();
    const settled = res === undefined ? undefined : lookedUp(res, op, epoch);
    if (settled === "pending") {
      setWaitingForServer(pr, false);
      failures = 0;
      await sleep(1000);
      stillCurrent();
      continue;
    }
    if (settled !== undefined) {
      setWaitingForServer(pr, false);
      return settled;
    }
    // A failed request, or an answer that names no known status, which is
    // no answer: ask again after the backoff. Looping straight back would
    // never yield to a timer, and would hammer the server.
    failures++;
    setWaitingForServer(pr, true);
    await sleep(BACKOFF[Math.min(failures - 1, BACKOFF.length - 1)]!);
    stillCurrent();
  }
};

/** What a write's refusal proves, once the refusals it is sent again after are handled. */
const settleRefusal = (
  pr: PrLocated,
  err: ApiError,
  code: WriteRefusalCode | undefined,
  op: string,
  epoch: number,
): WriteOutcome<never> | Promise<WriteOutcome<never>> => {
  switch (code) {
    case "pending":
      return lookupOperation(pr, op, epoch);
    case "outcome-unknown":
      return { kind: "indeterminate" };
    case "change_needs_recovery":
      return { kind: "recovering", op, epoch };
    case "stale_epoch":
    case "owner_changed":
      return { kind: "owner", epoch: err.epoch ?? null };
    // Nothing ran under the id: refused as the server says.
    case "refused":
    case "op_issued_ahead":
    case "change_stale":
    case undefined:
      break;
    default: {
      const unhandled: never = code;
      return unhandled;
    }
  }
  if (err.status >= 500 && typeof err.committed === "number") {
    return { kind: "committed", epoch, receipt: { committed: err.committed } };
  }
  return {
    kind: "refused",
    reason: err.message,
    ...(err.code === undefined ? {} : { code: err.code }),
    error: err,
  };
};

/**
 * Sends one write and settles what its answer proves. It is sent again only when the answer
 * proves nothing ran: a `change_stale` refusal under a fresh operation id, after 1 s, 2 s, then
 * 5 s; an `op_issued_ahead` refusal (the server's clock was behind the id's, nothing registered)
 * once, at once, under a fresh id; a `stale_epoch` refusal (answered before its id was
 * registered) under the same id, when `staleEpoch` says so. Any other answer that does not
 * settle it is looked up, never resent.
 * `beforeSend` runs right before every send, a resend included, and throws to send nothing.
 */
const attemptWrite = async <R>(
  pr: PrLocated,
  send: (op: string, epoch: number) => Promise<R>,
  stillCurrent: () => void,
  staleEpoch?: (epoch: number | null) => Promise<boolean>,
  beforeSend: () => void = () => {},
): Promise<WriteOutcome<R>> => {
  let op = newOperationId();
  let staleResends = 0;
  let reissued = false;
  for (;;) {
    const epoch = epochOf(pr);
    beforeSend();
    try {
      const answer = await send(op, epoch);
      stillCurrent();
      if (staleResends > 0) setWaitingForServer(pr, false);
      if (
        typeof answer === "object" &&
        answer !== null &&
        "duplicate" in answer &&
        (answer as { duplicate?: unknown }).duplicate === true
      ) {
        needAll(pr, "fresh");
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a duplicate answers its lookup's shape
        const { receipt } = answer as unknown as { receipt: WriteReceipt };
        return { kind: "committed", epoch, receipt };
      }
      return { kind: "answered", answer };
    } catch (err: unknown) {
      if (err instanceof QueueReset || err instanceof Rebound) throw err;
      stillCurrent();
      // The server's offline refusal: nothing was sent.
      if (err instanceof OfflineError) return { kind: "refused", reason: err.message, error: err };
      // Network failure, abort, non-JSON body: an unknown outcome.
      if (!(err instanceof ApiError)) return lookupOperation(pr, op, epoch);
      const code = isWriteRefusalCode(err.code) ? err.code : undefined;
      if (code === "op_issued_ahead" && !reissued) {
        reissued = true;
        op = newOperationId();
        continue;
      }
      if (code === "change_stale") {
        const wait = STALE_RESENDS[staleResends];
        if (wait === undefined) {
          setWaitingForServer(pr, false);
          return { kind: "refused", reason: CHANGE_STALE_TEXT, code: "change_stale" };
        }
        staleResends++;
        setWaitingForServer(pr, true);
        await sleep(wait);
        stillCurrent();
        op = newOperationId();
        continue;
      }
      if (staleResends > 0) setWaitingForServer(pr, false);
      if (code === "stale_epoch" && staleEpoch) {
        const current = typeof err.payload.epoch === "number" ? err.payload.epoch : null;
        if (await staleEpoch(current)) {
          stillCurrent();
          continue;
        }
        if (current === null) {
          return { kind: "refused", reason: OWNED_ELSEWHERE_TEXT, code: "stale_epoch", error: err };
        }
      }
      return settleRefusal(pr, err, code, op, epoch);
    }
  }
};

/**
 * The PR's hold while its change is recovered. It is the PR's, next to its queue, never the
 * write's that met it, so retiring or dropping that write does not end it: only the recovery's
 * own outcome does. `released` settles once every write it holds was looked up again.
 */
interface Hold {
  count: number;
  released: Promise<void>;
  release: () => void;
  /** The epoch subscriptions its writes wait on. */
  waits: Set<() => void>;
}

// oxlint-disable-next-line purr/no-adhoc-state -- per-PR write hold, beside the queues
const holds = new Map<string, Hold>();

const holdOf = (key: string): Hold => {
  let hold = holds.get(key);
  if (!hold) {
    const { promise, resolve } = Promise.withResolvers<void>();
    hold = { count: 0, released: promise, release: resolve, waits: new Set() };
    holds.set(key, hold);
    setRecovering(key, true);
  }
  return hold;
};

const endHold = (key: string, hold: Hold): void => {
  for (const off of hold.waits) off();
  hold.waits.clear();
  if (holds.get(key) === hold) {
    holds.delete(key);
    setRecovering(key, false);
  }
  hold.release();
};

/** Resolves once nothing holds the PR's writes. */
const unheld = async (key: string): Promise<void> => {
  for (let hold = holds.get(key); hold; hold = holds.get(key)) await hold.released;
};

/**
 * A write the change could not settle: held until the PR's epoch moves (its change acquired
 * again, which recovers it), then looked up once, where its receipt says what became of it; at
 * once when its epoch has moved already. Nothing polls meanwhile.
 */
const settleAfterRecovery = <R>(
  pr: PrLocated,
  op: string,
  epoch: number,
): Promise<LandedOutcome<R>> => {
  const key = prKeyStr(pr);
  const hold = holdOf(key);
  hold.count++;
  return new Promise((resolve) => {
    const settle = (outcome: LandedOutcome<R>): void => {
      resolve(outcome);
      hold.count--;
      if (hold.count === 0) endHold(key, hold);
    };
    const lookUp = (): void => {
      lookupOperation(pr, op, epoch).then(
        (outcome) => {
          if (outcome.kind === "recovering") wait();
          else settle(outcome);
        },
        () => settle({ kind: "indeterminate" }),
      );
    };
    const wait = (): void => {
      const off = onOwnerChange((moved) => {
        if (prKeyStr(moved) !== key) return;
        off();
        hold.waits.delete(off);
        lookUp();
      });
      hold.waits.add(off);
    };
    // The PR's ownership may have moved before the write's refusal arrived: that epoch was
    // announced already, and is not again (a recovery of a recovered change answers it as is).
    if (epochOf(pr) !== epoch) lookUp();
    else wait();
  });
};

/**
 * Recovers `pr`'s change now (a local change's): the server releases and acquires it again,
 * which recovers it, and its new epoch settles the writes the PR holds.
 */
export const recoverNow = async (pr: PrLocated): Promise<void> => {
  const { stamp } = await post<{ stamp: LedgerStamp }>(`${prApiPath(pr)}/recover`);
  seeEpoch(pr, stamp.epoch, stamp.revision);
};

const drainQueue = async (pr: PrLocated): Promise<void> => {
  const key = prKeyStr(pr);
  if (activeDrains.has(key)) return;
  activeDrains.add(key);
  const started = stampOf(key);
  const stillCurrent = (): void => {
    if (started !== stampOf(key)) throw new QueueReset();
  };

  try {
    const queue = queues.get(key);
    if (!queue) return;
    while (queue.length > 0) {
      const item = queue[0]!;
      // Later writes would meet the same refusal: none is sent while the change is recovered.
      if (holds.has(key)) {
        for (const waiting of queue) waiting.held = true;
        await unheld(key);
        stillCurrent();
      }

      let outcome: LandedOutcome<unknown>;
      if (item.held && !item.binding.current()) {
        // Held, it resumes only as the identity it was queued as.
        outcome = { kind: "refused", reason: REBOUND_TEXT, code: "rebound" };
      } else {
        let sent: WriteOutcome<unknown>;
        // A send (a resend included) goes out only as the identity it was queued as.
        const stillBound = (): void => {
          if (item.binding.revision !== null && !item.binding.current()) throw new Rebound();
        };
        try {
          sent = await attemptWrite(
            pr,
            (op, epoch) => item.write.send(op, epoch, stillBound),
            stillCurrent,
            undefined,
            () => {
              stillBound();
              item.dispatched = true;
            },
          );
        } catch (error) {
          if (!(error instanceof Rebound)) throw error;
          sent = { kind: "refused", reason: REBOUND_TEXT, code: "rebound" };
        }
        if (sent.kind === "recovering") {
          for (const waiting of queue) waiting.held = true;
          outcome = await settleAfterRecovery(pr, sent.op, sent.epoch);
        } else {
          outcome = sent;
        }
        stillCurrent();
      }

      if (outcome.kind === "owner" && outcome.epoch !== null) {
        seeEpoch(pr, outcome.epoch);
      }

      landedRunningPrs.add(key);
      try {
        await item.write.landed(outcome);
      } catch (err: unknown) {
        console.error("Error in write landed callback:", err);
      } finally {
        if (started === stampOf(key)) landedRunningPrs.delete(key);
      }
      stillCurrent();

      item.resolve(outcome);
      queue.shift();
    }
  } catch (err: unknown) {
    // A reset dropped this drain's queue: nothing is left to settle.
    if (!(err instanceof QueueReset)) throw err;
  } finally {
    // After a reset the key may belong to a newer drain.
    if (started === stampOf(key)) activeDrains.delete(key);
  }
};

export const enqueue = <R>(pr: PrLocated, write: QueuedWrite<R>): Promise<LandedOutcome<R>> => {
  const key = prKeyStr(pr);
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }
  queueRefs.set(key, pr);

  return new Promise<LandedOutcome<R>>((resolve, reject) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const item = {
      write,
      resolve,
      reject,
      binding: captureWriteBinding(pr.locator),
      held: holds.has(key),
      dispatched: false,
    } as QueueItem<unknown>;
    queue.push(item);
    void drainQueue(pr);
  });
};

/**
 * A review write outside the queue (a comment, a reply, a resolve…), sent under its own
 * operation id once nothing holds its PR. A PR with no epoch seen yet has its session opened
 * first (`open`), which acquires it and names its epoch. A `stale_epoch` refusal is sent again
 * once: at the epoch it names, or, naming none, after the session is opened again (`open(true)`)
 * when it was not opened for this write already; otherwise the PR is another window's. Every
 * send is made only while the PR still acts as `binding`, the binding its gesture started under
 * (now, by default): rebound meanwhile, nothing is sent and the write lands refused (`rebound`),
 * its draft kept.
 */
export const sendReviewWrite = async <R>(
  pr: PrLocated,
  send: (op: string, epoch: number) => Promise<R>,
  open: (again: boolean) => Promise<void>,
  binding: WriteBinding = captureWriteBinding(pr.locator),
): Promise<LandedOutcome<R>> => {
  const key = prKeyStr(pr);
  const rebound: LandedOutcome<R> = { kind: "refused", reason: REBOUND_TEXT, code: "rebound" };
  if (holds.has(key)) {
    await unheld(key);
    if (!binding.current()) return rebound;
  }
  let opened = false;
  let openError: unknown;
  const openSession = async (again: boolean): Promise<boolean> => {
    try {
      await open(again);
      opened = true;
      return true;
    } catch (error) {
      openError = error;
      return false;
    }
  };
  const openRefused = (): LandedOutcome<R> => ({
    kind: "refused",
    reason: openError instanceof Error ? openError.message : String(openError),
    ...(openError instanceof ApiError && openError.code !== undefined
      ? { code: openError.code }
      : {}),
    error: openError,
  });
  // Nothing is sent to a PR whose session cannot be opened.
  if (epochOf(pr) === 0 && !(await openSession(false))) return openRefused();
  let resent = false;
  try {
    const sent = await attemptWrite(
      pr,
      send,
      () => {},
      async (epoch) => {
        if (resent) return false;
        if (epoch !== null) seeEpoch(pr, epoch);
        else if (opened || !(await openSession(true))) return false;
        resent = true;
        return true;
      },
      // Sent only as the binding it started under: the PR may have been rebound while its
      // session was opened, or before a resend.
      () => {
        if (!binding.current()) throw new Rebound();
      },
    );
    if (openError !== undefined) return openRefused();
    return sent.kind === "recovering" ? await settleAfterRecovery(pr, sent.op, sent.epoch) : sent;
  } catch (error) {
    if (error instanceof Rebound) return rebound;
    if (!(error instanceof QueueReset)) throw error;
    return { kind: "refused", reason: ACCOUNT_CHANGED_TEXT, code: "account-changed" };
  }
};

export const resetReviewQueue = (): void => {
  generation++;
  queues.clear();
  queueRefs.clear();
  activeDrains.clear();
  landedRunningPrs.clear();
  for (const [key, hold] of holds) endHold(key, hold);
  useWaitingStore.setState({ waiting: new Set(), recovering: new Set() });
};

/** Forgets one PR's queue: its drain and lookups stop at their next await. */
const resetPrQueue = (key: string): void => {
  prGenerations.set(key, (prGenerations.get(key) ?? 0) + 1);
  queues.delete(key);
  queueRefs.delete(key);
  activeDrains.delete(key);
  landedRunningPrs.delete(key);
  useWaitingStore.setState((s) => {
    if (!s.waiting.has(key)) return s;
    const next = new Set(s.waiting);
    next.delete(key);
    return { waiting: next };
  });
};

/**
 * An account reset of the PRs `owns` accepts, by their `prKey` (every PR by
 * default): their intents not yet sent are refused as `account-changed`. A
 * write already handed to fetch is left to settle with its own outcome, its
 * queue draining it alone; a queue with none is forgotten. Other PRs' queues
 * keep draining: a PR served by another identity is untouched by a global
 * change.
 */
export const dropQueuedIntents = (owns: (pr: string) => boolean = () => true): void => {
  let hadItems = false;
  for (const [key, ref] of queueRefs) {
    if (!owns(ref.locator)) continue;
    const queue = queues.get(key) ?? [];
    const out = queue[0]?.dispatched === true ? queue[0] : undefined;
    for (const item of queue) {
      if (item === out) continue;
      hadItems = true;
      item.resolve({
        kind: "refused",
        reason: ACCOUNT_CHANGED_TEXT,
        code: "account-changed",
      });
    }
    if (out) queue.splice(1);
    else resetPrQueue(key);
  }
  if (hadItems) {
    toast(ACCOUNT_CHANGED_TEXT);
  }
};
