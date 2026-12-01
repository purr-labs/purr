import { prApiPath } from "@purr/api-types";
import { create } from "zustand";
import type { PrRefPayload } from "@purr/api-types";
import { ApiError, api } from "../api.ts";
import { toast } from "../store.ts";
import { epochOf, seeEpoch } from "./reviewOwners.ts";
import { needAll } from "./reviewDemand.ts";
import { prRefKey } from "./prRef.ts";
import type { PendingReview } from "./pendingReview.ts";

export interface QueuedWrite<R> {
  /** The intent shown until the write settles. */
  intent: PendingReview;
  /** The request: POSTs with `?op=<id>&epoch=<n>` and answers the parsed body. */
  send: (op: string, epoch: number) => Promise<R>;
  /** The write's answer (or a committed error / lookup) as a layer; called in queue order. */
  landed: (outcome: WriteOutcome<R>) => void | Promise<void>;
}

export type WriteOutcome<R> =
  | { kind: "answered"; answer: R } // has committed, at, epoch
  | { kind: "committed"; committed: number; epoch: number } // committed error or lookup
  | { kind: "refused"; reason: string; code?: string } // stale, blocked, invalid, refused id
  | { kind: "owner"; epoch: number | null }; // stale_epoch / unknown-owner / owner_changed

interface QueueItem<R> {
  write: QueuedWrite<R>;
  resolve: (outcome: WriteOutcome<R>) => void;
  reject: (error: unknown) => void;
}

interface LookupResponse {
  status: "pending" | "refused" | "committed" | "unknown-owner";
  committed?: number;
}

const BACKOFF = [1000, 2000, 5000, 10000, 30000];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const prKeyStr = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

const queues = new Map<string, QueueItem<unknown>[]>();
/** Each queue's PR as enqueued, so a reset can ask whether it owns the queue by the PR's key. */
const queueRefs = new Map<string, PrRefPayload>();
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

const useWaitingStore = create<{ waiting: ReadonlySet<string> }>(() => ({
  waiting: new Set(),
}));

export const setWaitingForServer = (pr: PrRefPayload, isWaiting: boolean): void => {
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

export const isWaitingForServer = (pr: PrRefPayload | null): boolean =>
  pr ? useWaitingStore.getState().waiting.has(prKeyStr(pr)) : false;

export const useWaitingForServer = (pr: PrRefPayload | null): boolean =>
  useWaitingStore((s) => (pr ? s.waiting.has(prKeyStr(pr)) : false));

/** Whether a write of the PR is out or waiting (instant Undo needs none). */
export const busy = (pr: PrRefPayload): boolean => {
  const key = prKeyStr(pr);
  const queue = queues.get(key);
  if (!queue || queue.length === 0) return false;
  if (queue.length > 1) return true;
  return !landedRunningPrs.has(key);
};

const lookupOperation = async (
  pr: PrRefPayload,
  op: string,
  epoch: number,
): Promise<WriteOutcome<never>> => {
  const key = prKeyStr(pr);
  const started = stampOf(key);
  const stillCurrent = (): void => {
    if (started !== stampOf(key)) throw new QueueReset();
  };
  let failures = 0;
  for (;;) {
    let res: LookupResponse | undefined;
    try {
      const url = `${prApiPath(pr)}/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`;
      res = await api<LookupResponse>(url);
    } catch {
      res = undefined;
    }
    stillCurrent();
    if (res?.status === "pending") {
      setWaitingForServer(pr, false);
      failures = 0;
      await sleep(1000);
      stillCurrent();
      continue;
    }
    if (res?.status === "committed") {
      setWaitingForServer(pr, false);
      return { kind: "committed", committed: res.committed ?? 0, epoch };
    }
    if (res?.status === "refused") {
      setWaitingForServer(pr, false);
      return { kind: "refused", reason: "refused by server" };
    }
    if (res?.status === "unknown-owner") {
      setWaitingForServer(pr, false);
      return { kind: "owner", epoch: null };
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

const drainQueue = async (pr: PrRefPayload): Promise<void> => {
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

      const op = crypto.randomUUID();
      const epoch = epochOf(pr);
      let outcome: WriteOutcome<unknown>;

      try {
        const answer = await item.write.send(op, epoch);
        stillCurrent();
        if (
          typeof answer === "object" &&
          answer !== null &&
          "duplicate" in answer &&
          (answer as { duplicate?: unknown }).duplicate === true
        ) {
          const committed =
            "committed" in answer && typeof answer.committed === "number" ? answer.committed : 0;
          needAll(pr, "fresh");
          outcome = { kind: "committed", committed, epoch };
        } else {
          outcome = { kind: "answered", answer };
        }
      } catch (err: unknown) {
        if (err instanceof QueueReset) throw err;
        stillCurrent();
        if (err instanceof ApiError) {
          if (err.status === 409 && err.code === "pending") {
            outcome = await lookupOperation(pr, op, epoch);
          } else if (
            err.status === 409 &&
            (err.code === "stale_epoch" ||
              err.code === "owner_changed" ||
              err.code === "unknown-owner")
          ) {
            outcome = { kind: "owner", epoch: err.epoch ?? null };
          } else if (err.status >= 500 && typeof err.committed === "number") {
            outcome = { kind: "committed", committed: err.committed, epoch };
          } else {
            outcome = { kind: "refused", reason: err.message, code: err.code };
          }
        } else {
          // Network failure, abort, non-JSON body -> unknown outcome
          outcome = await lookupOperation(pr, op, epoch);
        }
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

export const enqueue = <R>(pr: PrRefPayload, write: QueuedWrite<R>): Promise<WriteOutcome<R>> => {
  const key = prKeyStr(pr);
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }
  queueRefs.set(key, pr);

  return new Promise<WriteOutcome<R>>((resolve, reject) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const item = { write, resolve, reject } as QueueItem<unknown>;
    queue.push(item);
    void drainQueue(pr);
  });
};

export const resetReviewQueue = (): void => {
  generation++;
  queues.clear();
  queueRefs.clear();
  activeDrains.clear();
  landedRunningPrs.clear();
  useWaitingStore.setState({ waiting: new Set() });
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
 * default): their queued intents are refused as `account-changed` and their
 * queues forgotten. Other PRs' queues keep draining: a PR served by another
 * identity is untouched by a global change (spec §7).
 */
export const dropQueuedIntents = (owns: (pr: string) => boolean = () => true): void => {
  let hadItems = false;
  for (const [key, ref] of queueRefs) {
    if (!owns(prRefKey(ref))) continue;
    for (const item of queues.get(key) ?? []) {
      hadItems = true;
      item.resolve({
        kind: "refused",
        reason: "Account changed — pending review actions were dropped",
        code: "account-changed",
      });
    }
    resetPrQueue(key);
  }
  if (hadItems) {
    toast("Account changed — pending review actions were dropped");
  }
};
