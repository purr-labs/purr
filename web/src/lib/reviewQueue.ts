import { create } from "zustand";
import type { PrRefPayload } from "@purr/api-types";
import { ApiError, api } from "../api.ts";
import { prPath } from "../queries.ts";
import { epochOf, seeEpoch } from "./reviewOwners.ts";
import { needAll, queueActivity } from "./reviewReads.ts";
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
const activeDrains = new Set<string>();
const landedRunningPrs = new Set<string>();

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
  let failures = 0;
  for (;;) {
    try {
      const url = `${prPath(pr)}/review/ops/${encodeURIComponent(op)}?epoch=${epoch}`;
      const res = await api<LookupResponse>(url);
      setWaitingForServer(pr, false);
      failures = 0;

      if (res.status === "pending") {
        await sleep(1000);
        continue;
      }
      if (res.status === "committed") {
        return { kind: "committed", committed: res.committed ?? 0, epoch };
      }
      if (res.status === "refused") {
        return { kind: "refused", reason: "refused by server" };
      }
      if (res.status === "unknown-owner") {
        return { kind: "owner", epoch: null };
      }
    } catch {
      failures++;
      setWaitingForServer(pr, true);
      const delay = BACKOFF[Math.min(failures - 1, BACKOFF.length - 1)]!;
      await sleep(delay);
    }
  }
};

const drainQueue = async (pr: PrRefPayload): Promise<void> => {
  const key = prKeyStr(pr);
  if (activeDrains.has(key)) return;
  activeDrains.add(key);

  try {
    const queue = queues.get(key);
    if (!queue) return;
    while (queue.length > 0) {
      const item = queue[0]!;
      queueActivity(pr, true);

      const op = crypto.randomUUID();
      const epoch = epochOf(pr);
      let outcome: WriteOutcome<unknown>;

      try {
        const answer = await item.write.send(op, epoch);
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
        landedRunningPrs.delete(key);
      }

      item.resolve(outcome);
      queue.shift();
      queueActivity(pr, queue.length > 0);
    }
  } finally {
    activeDrains.delete(key);
  }
};

export const enqueue = <R>(pr: PrRefPayload, write: QueuedWrite<R>): Promise<WriteOutcome<R>> => {
  const key = prKeyStr(pr);
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }

  return new Promise<WriteOutcome<R>>((resolve, reject) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const item = { write, resolve, reject } as QueueItem<unknown>;
    queue.push(item);
    void drainQueue(pr);
  });
};

export const resetReviewQueue = (): void => {
  queues.clear();
  activeDrains.clear();
  landedRunningPrs.clear();
  useWaitingStore.setState({ waiting: new Set() });
};
