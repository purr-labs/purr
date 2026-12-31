// One mutex per clone directory, for the two writers that can touch a clone:
// purr's own `fetchPullRequest` (an open, a refresh, a second PR of the same
// repo) and a background deepen step.
//
// Why this exists at all: git already serialises two concurrent fetches in
// one repository — by making the second one FAIL
// (`fatal: Unable to create '<dir>/shallow.lock': File exists.`, exit 128,
// verified). A refresh failing because a background download happened to be
// mid-step is not acceptable, and a deepen step also rewrites `FETCH_HEAD`
// (every fetch does), which `fetchPullRequest` reads back a moment after its
// own fetch. So the two are ordered here instead of colliding there.
//
// Priority, not plain FIFO: a FOREGROUND caller (someone is waiting on a
// request) is always admitted before a BACKGROUND one (a deepen step, which
// nobody is watching). A background section already running is never
// pre-empted — a foreground arrival waits for exactly that one step, which is
// what bounds a refresh's worst-case latency to one step rather than to the
// whole multi-minute job. That bound is the entire reason the deepen job is
// stepped (design §3.4.2/§3.4.3).
//
// Git READS (`show`, `diff`, `blame`, `grep`, `cat-file`) deliberately do NOT
// take this lock: git's object store is append-only and a fetched pack only
// becomes visible once its index is written, so a reader never needs to wait
// for a writer.
//
// Cross-process contention (two purr servers deepening the same cache clone)
// is NOT this queue's problem: it serialises through git's own `shallow.lock`,
// and the deepen job classifies that failure as `busy` and retries. purr
// writes no lock file of its own.

import { statSync } from "node:fs";
import { join } from "node:path";
import { AccountChangedError, type Account, type Lease } from "./account/account.ts";

export interface RunExclusiveOptions {
  /**
   * A deepen step: admitted only when no foreground caller is running OR
   * waiting. Defaults to false — a foreground caller.
   */
  background?: boolean;
  /**
   * How long a FOREGROUND caller will wait for the lane before giving up with
   * `LaneBusyError`. Omitted means forever, which is right when the thing
   * ahead is one bounded deepen step.
   *
   * It is not right when the thing ahead is the finishing `--unshallow`: that
   * is a single fetch of the whole remaining history, minutes to hours on a
   * large repo, and a refresh queued behind it simply never answered — the
   * button spun with nothing to explain it. A bounded wait turns that into a
   * message the UI can show.
   */
  timeoutMs?: number;
  /**
   * Gates `timeoutMs`: re-checked every time the timer elapses, and the caller
   * keeps waiting (with a fresh timer) whenever it answers false. Omitted means
   * the timeout applies unconditionally.
   *
   * This is what makes the bound above apply to the ONE case it exists for.
   * `timeoutMs` alone bounded every foreground fetch by wall clock, so a second
   * PR of the same repo — or a refresh — was refused with `clone_busy` whenever
   * an ORDINARY deepen step happened to run longer than the timeout, which the
   * adaptive controller grows steps to do (10–60 s) by design. A step is bounded
   * by being a step: the foreground caller is admitted the moment it ends
   * (priority, above), so waiting for one needs no clock at all. Only the
   * finishing `--unshallow` — no next step to wait for — does.
   */
  timeoutWhen?: () => boolean;
  account?: Account;
  lease?: Lease | null;
}

/**
 * A foreground caller gave up waiting for a clone's lane (see `timeoutMs`).
 * Distinct from any git failure: nothing was attempted, and retrying once the
 * download finishes will work.
 */
export class LaneBusyError extends Error {
  constructor(dir: string) {
    super(`another fetch is using ${dir} — it will be available when that finishes`);
  }
}

/**
 * Names one writing of the bare clone `dir`'s `shallow` file, where git keeps the cut of its
 * history. Every write replaces the file, so a cut that moved and moved back has another stamp.
 * Null when there is none: the clone is empty, or has all of its history.
 */
export const cutStamp = (dir: string): string | null => {
  try {
    const stat = statSync(join(dir, "shallow"), { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.ctimeNs}` : null;
  } catch {
    return null;
  }
};

export interface FetchQueue {
  /**
   * Runs `fn` with exclusive access to `dir`. Different dirs never wait on
   * each other. `fn`'s rejection propagates to the caller and releases the
   * lock either way.
   */
  runExclusive: <T>(
    dir: string,
    options: RunExclusiveOptions,
    fn: () => T | Promise<T>,
  ) => Promise<T>;
  /** The `cutStamp` of `dir` from when its running section started; null when none is running or
   *  the clone had no cut. */
  cutAtStart: (dir: string) => string | null;
  /** How many callers are waiting for `dir` (0 when nothing is queued) — for tests. */
  waiting: (dir: string) => number;
}

interface Task {
  start: () => void;
}

interface Lane {
  running: boolean;
  /** Set while a section runs. */
  cutAtStart: string | null;
  foreground: Task[];
  background: Task[];
}

export const createFetchQueue = (): FetchQueue => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: git fetch concurrency lanes
  const lanes = new Map<string, Lane>();

  const laneFor = (dir: string): Lane => {
    const existing = lanes.get(dir);
    if (existing) return existing;
    const lane: Lane = { running: false, cutAtStart: null, foreground: [], background: [] };
    lanes.set(dir, lane);
    return lane;
  };

  const pump = (dir: string, lane: Lane): void => {
    if (lane.running) return;
    // Foreground first, unconditionally: this IS the priority rule — a
    // background task waits while any foreground caller is queued.
    const next = lane.foreground.shift() ?? lane.background.shift();
    if (!next) {
      // Nothing left: drop the lane so the map never grows one entry per
      // clone directory the process has ever fetched into.
      if (lanes.get(dir) === lane) lanes.delete(dir);
      return;
    }
    lane.running = true;
    lane.cutAtStart = cutStamp(dir);
    next.start();
  };

  return {
    runExclusive: <T>(dir: string, options: RunExclusiveOptions, fn: () => T | Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        const lane = laneFor(dir);
        let timer: ReturnType<typeof setTimeout> | null = null;
        let abandoned = false;
        const task: Task = {
          start: () => {
            if (timer !== null) clearTimeout(timer);
            // The caller stopped waiting. Release the lane immediately rather
            // than running work nobody is listening for.
            if (abandoned) {
              lane.running = false;
              lane.cutAtStart = null;
              pump(dir, lane);
              return;
            }
            const release = (): void => {
              lane.running = false;
              lane.cutAtStart = null;
              pump(dir, lane);
            };
            if (options.account && options.lease !== undefined && options.lease !== null) {
              if (!options.account.isCurrent(options.lease)) {
                reject(new AccountChangedError());
                release();
                return;
              }
            }
            // `Promise.resolve().then(fn)` (rather than calling `fn` here)
            // keeps `fn`'s synchronous start off this tick, so admission
            // order and resolution order are both observable and stable.
            //
            // Settle BEFORE releasing: the awaiting caller's continuation is
            // then queued ahead of the next task's `fn`, so "A finished, then
            // B started" is what a test (and a reader) actually sees.
            void Promise.resolve()
              .then(fn)
              .then(
                (value) => {
                  resolve(value);
                  release();
                },
                (error: unknown) => {
                  reject(error instanceof Error ? error : new Error(String(error)));
                  release();
                },
              );
          },
        };
        (options.background ? lane.background : lane.foreground).push(task);
        // Armed BEFORE the pump: if the lane is free the task starts
        // synchronously inside it and clears this on the way through.
        if (options.timeoutMs !== undefined && !options.background) {
          const timeoutMs = options.timeoutMs;
          const gate = options.timeoutWhen;
          const arm = (): void => {
            timer = setTimeout(() => {
              // Still waiting on something the queue itself bounds (a deepen
              // step): keep waiting, and look again one interval later.
              if (gate !== undefined && !gate()) return arm();
              abandoned = true;
              reject(new LaneBusyError(dir));
            }, timeoutMs);
            // Never hold the process open for a wait nobody is watching.
            timer.unref();
          };
          arm();
        }
        pump(dir, lane);
      }),
    cutAtStart: (dir) => lanes.get(dir)?.cutAtStart ?? null,
    waiting: (dir) => {
      const lane = lanes.get(dir);
      return lane ? lane.foreground.length + lane.background.length : 0;
    },
  };
};

/**
 * The process-wide queue. A clone directory is a PROCESS-global resource (two
 * servers in one test process, the CLI and a server, a deepen job and a
 * session build all reach the same path), so the mutex that guards it is one
 * instance rather than something threaded through every constructor — which
 * is also what makes "`createSessionManager` shares one queue with the
 * deepener" true by construction instead of by wiring.
 */
export const fetchQueue: FetchQueue = createFetchQueue();
