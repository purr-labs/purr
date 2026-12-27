import { Worker } from "node:worker_threads";
import { basename } from "node:path";
import * as git from "./git.ts";
import {
  DETECTOR_VERSION,
  PHASE_A_OPTIONS,
  PHASE_B_OPTIONS,
  type MoveDetectionOptions,
} from "./movedCode.ts";
import type { MoveOutlinesMap } from "./symbolMoves.ts";
import type {
  CodeMove,
  MoveComparisonResponse,
  MovesResponse,
  WhitespaceMode,
} from "@purr/api-types";
import type { MoveWorkerDetectRequest, MoveWorkerResponse } from "./moveWorker.ts";
import { MoveCache, type MoveCacheKey } from "./moveCache.ts";
import { OUTLINE_VERSION } from "./symbols/extract.ts";
import { publishMoveIndexUpdated, type ChangeEventBody } from "./events.ts";
import { localChangeDir } from "./providers/local/namespace.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import { createCache, type Cache, type DisposerScope } from "./cache.ts";

export { DETECTOR_VERSION };

/**
 * Default inactivity deadline for symbol outline acquisition before Phase B or
 * historical move detection gives up and leaves the scope retryable. Reset each
 * time a file's outline completes.
 */
export const DEFAULT_OUTLINE_INACTIVITY_MS = 30_000;

export class OutlineAcquisitionTimeoutError extends Error {
  constructor(inactivityMs: number) {
    super(`Outline acquisition timed out after ${inactivityMs}ms of inactivity`);
    this.name = "OutlineAcquisitionTimeoutError";
  }
}

export type OutlinesForFn = (
  repoDir: string,
  baseRev: string,
  headRev: string,
  onProgress?: () => void,
) => Promise<MoveOutlinesMap | undefined> | MoveOutlinesMap | undefined;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isWorkerSuccessResult = (
  value: unknown,
): value is {
  moves: CodeMove[];
  curtailed: boolean;
  skippedFiles: number;
  skippedPaths: string[];
} =>
  isRecord(value) &&
  Array.isArray(value.moves) &&
  typeof value.curtailed === "boolean" &&
  typeof value.skippedFiles === "number" &&
  Array.isArray(value.skippedPaths);

/**
 * Thrown when a comparison request specifies an expected base or head
 * revision that does not match the currently resolved scope.
 */
export class StaleScopeError extends Error {
  constructor(message = "stale revisions: review scope has changed") {
    super(message);
    this.name = "StaleScopeError";
  }
}

/**
 * Thrown when a comparison request specifies a move ID not found in the index.
 */
export class MoveNotFoundError extends Error {
  constructor(id: string) {
    super(`unknown move id: ${id}`);
    this.name = "MoveNotFoundError";
  }
}

export interface MoveDetectionProgress {
  /** Cumulative moves discovered so far. Append-only: never shrinks between callbacks. */
  moves: CodeMove[];
  /** The pass that just completed: 1 exact, 2 indentation-adjusted, 3 lightly edited. */
  pass: 1 | 2 | 3;
}

/**
 * Publishes `event` about `change`: the change names whom it is about (`ChangeRef`), the event says
 * only what changed, and the broker names the change.
 */
export type MoveEventPublisher = (
  event: ChangeEventBody<"move-index-updated">,
  change: ChangeRef,
) => void | Promise<void>;

export interface DetectMovesScopeOptions {
  repoDir: string;
  baseRev: string;
  headRev: string;
  whitespaceMode?: WhitespaceMode;
  prRef?: ChangeRef;
  repo?: string;
  options?: MoveDetectionOptions & {
    maxFiles?: number;
    cpuBurnMs?: number;
    phaseBCpuBurnMs?: number;
  };
  timeoutMs?: number;
  outlineTimeoutMs?: number;
  publish?: MoveEventPublisher;
  /**
   * The scope string the requester asked for, normalized ("head" for the whole pull
   * request). Published so clients can match without resolving oids — they cannot
   * resolve them the same way the server does.
   */
  scopeParam?: string;
  notify?: boolean;
}

export interface CompareMoveOptions {
  repoDir: string;
  baseRev: string;
  headRev: string;
  id: string;
  expectedBase: string;
  expectedHead: string;
  whitespaceMode?: WhitespaceMode;
  prRef?: ChangeRef;
  /** The scope as the client spelled it, which the moves' completion event carries. */
  scopeParam?: string;
  notify?: boolean;
}

export interface MoveTimerHandle {
  cancel?: () => void;
  unref?: () => unknown;
}

const defaultMoveSetTimeout = (callback: () => void, ms: number): MoveTimerHandle => {
  const timer = setTimeout(callback, ms);
  return {
    cancel: () => clearTimeout(timer),
    unref: () => timer.unref(),
  };
};

const defaultMoveClearTimeout = (handle: MoveTimerHandle | undefined): void => {
  handle?.cancel?.();
};

export interface MoveServiceOptions {
  workerUrl?: URL | string;
  timeoutMs?: number;
  outlineTimeoutMs?: number;
  maxCacheEntries?: number;
  moveCache?: MoveCache;
  publish?: MoveEventPublisher;
  cacheDir?: string;
  maxDiskCacheBytes?: number;
  progressNotificationDelayMs?: number;
  outlinesFor?: OutlinesForFn;
  outlineVersion?: string;
  setTimeout?: (callback: () => void, ms: number) => MoveTimerHandle;
  clearTimeout?: (handle: MoveTimerHandle | undefined) => void;
  scope: DisposerScope;
}

interface PendingInteractiveTask {
  worker: Worker;
  baseRev: string;
  headRev: string;
  options: DetectMovesScopeOptions;
  detectOptions?: MoveDetectionOptions & { maxFiles?: number; cpuBurnMs?: number };
  timeoutMs: number;
  resolve: (res: {
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  deadline: number;
  retried?: boolean;
}

interface ActiveBackgroundTask {
  id: number;
  worker: Worker;
  cacheKey: string;
  repo: MoveCacheKey;
  options: DetectMovesScopeOptions;
  timer?: NodeJS.Timeout;
  cancelOutline?: () => void;
  resolve: (res: {
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }) => void;
  reject: (err: Error) => void;
}

export class MoveService {
  private interactiveWorker: Worker | null = null;
  private backgroundWorker: Worker | null = null;
  private workerUrl: URL | string;
  private defaultTimeoutMs: number;
  private maxCacheEntries: number;
  private moveCache: MoveCache;
  private publisher?: MoveEventPublisher;
  private progressNotificationDelayMs: number;
  private outlinesFor?: OutlinesForFn;
  private outlineVersion?: string;
  private outlineTimeoutMs?: number;
  private setTimer: (callback: () => void, ms: number) => MoveTimerHandle;
  private clearTimer: (handle: MoveTimerHandle | undefined) => void;

  private nextTaskId = 1;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: pending interactive move tasks
  private pendingInteractiveTasks = new Map<number, PendingInteractiveTask>();
  private activeBackgroundTask: ActiveBackgroundTask | null = null;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight move detections
  private inFlight = new Map<string, Promise<MovesResponse>>();
  private cache: Cache<string, MovesResponse>;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: known move task keys
  private knownKeys = new Set<string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: scope sequences
  private scopeSequences = new Map<string, number>();

  private isTerminated = false;
  private activePhaseB: { cacheKey: string } | null = null;
  private phaseBWaiters: Array<() => void> = [];

  private historicalWorker: Worker | null = null;
  private activeHistoricalTask: {
    id: number;
    worker: Worker;
    timer?: NodeJS.Timeout;
    resolve: (res: {
      moves: CodeMove[];
      curtailed: boolean;
      skippedFiles: number;
      skippedPaths: string[];
    }) => void;
    reject: (err: Error) => void;
  } | null = null;

  private historicalQueue: Array<{
    key: string;
    repoDir: string;
    baseRev: string;
    headRev: string;
    prRef?: ChangeRef;
    publish?: MoveEventPublisher;
    generation?: number;
  }> = [];
  private isProcessingHistorical = false;
  private runningHistoricalKey: string | null = null;
  private historicalBudgetStart: number | null = null;
  private cancelHistoricalOutline?: () => void;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: failed historical tasks
  private failedHistorical = new Map<string, { headRev: string; generation?: number }>();
  private historicalIdleResolvers: Array<() => void> = [];

  private progressNotifyTimer?: NodeJS.Timeout;
  private pendingProgressEvent?: {
    event: ChangeEventBody<"move-index-updated">;
    change: ChangeRef;
    publish?: MoveEventPublisher;
  };

  constructor(options: MoveServiceOptions) {
    if (!options?.scope) {
      throw new Error("MoveService requires an owner scope");
    }
    this.workerUrl = options.workerUrl ?? new URL("./moveWorker.ts", import.meta.url);
    this.defaultTimeoutMs = options.timeoutMs ?? 15_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 100;
    this.publisher = options.publish;
    this.progressNotificationDelayMs = options.progressNotificationDelayMs ?? 50;
    this.outlinesFor = options.outlinesFor;
    this.outlineTimeoutMs = options.outlineTimeoutMs;
    this.setTimer = options.setTimeout ?? defaultMoveSetTimeout;
    this.clearTimer = options.clearTimeout ?? defaultMoveClearTimeout;
    this.outlineVersion = this.outlinesFor
      ? (options.outlineVersion ?? OUTLINE_VERSION)
      : undefined;
    this.moveCache =
      options.moveCache ??
      new MoveCache({
        maxBytes: options.maxDiskCacheBytes,
        outlineVersion: this.outlineVersion,
      });
    const scope = options.scope;
    this.cache = createCache<string, MovesResponse>(
      {
        name: "move-service",
        invalidation: {
          on: "never",
          why: "code move analysis is content-addressed by base, head, and detector version",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: this.maxCacheEntries,
      },
      { scope },
      (k) => k,
    );
  }

  get isWorkerSpawned(): boolean {
    return (
      this.interactiveWorker !== null ||
      this.backgroundWorker !== null ||
      this.historicalWorker !== null
    );
  }

  get isInteractiveWorkerSpawned(): boolean {
    return this.interactiveWorker !== null;
  }

  get isBackgroundWorkerSpawned(): boolean {
    return this.backgroundWorker !== null;
  }

  get isHistoricalWorkerSpawned(): boolean {
    return this.historicalWorker !== null;
  }

  get hasActivePhaseB(): boolean {
    return this.activePhaseB !== null;
  }

  get hasPendingPhaseB(): boolean {
    return false;
  }

  private getCacheKey(
    repoDir: string,
    baseRev: string,
    headRev: string,
    options?: MoveDetectionOptions & { maxFiles?: number },
    whitespaceMode: WhitespaceMode = "shown",
  ): string {
    const optionsKey = options ? JSON.stringify(options, Object.keys(options).toSorted()) : "";
    const versionKey = this.outlineVersion
      ? `${DETECTOR_VERSION}-${this.outlineVersion}`
      : DETECTOR_VERSION;
    const modeKey = whitespaceMode === "hidden" ? "::ws-hidden" : "";
    return `${repoDir}::${baseRev}::${headRev}::${versionKey}${modeKey}::${optionsKey}`;
  }

  private async resolveRepoName(
    repoDir: string,
    explicitRepo?: string,
    prRef?: ChangeRef,
  ): Promise<MoveCacheKey> {
    // A local change's moves are its own, in its cache directory in its provider's namespace:
    // never a display name's, which a GitHub PR's may share.
    if (prRef?.kind === "local") {
      return { dir: localChangeDir("cache", prRef.provider, prRef.name, prRef.number) };
    }
    if (explicitRepo) return explicitRepo;
    if (prRef && prRef.ref.owner && prRef.ref.repo) return `${prRef.ref.owner}/${prRef.ref.repo}`;
    const remote = prRef ? await git.remoteRepoOf(repoDir, prRef.host) : null;
    if (remote) return remote;
    return basename(repoDir) || "repo";
  }

  /* --------------------------------------------------------------------------
   * Interactive Worker Lifecycle (Dedicated to Phase A & prompt responses)
   * -------------------------------------------------------------------------- */

  private updateInteractiveWorkerRef(): void {
    if (!this.interactiveWorker) return;
    if (this.pendingInteractiveTasks.size > 0) {
      this.interactiveWorker.ref();
    } else {
      this.interactiveWorker.unref();
    }
  }

  private ensureInteractiveWorker(): Worker {
    if (this.isTerminated) {
      throw new Error("MoveService terminated");
    }

    if (this.interactiveWorker) {
      this.updateInteractiveWorkerRef();
      return this.interactiveWorker;
    }

    const worker = new Worker(this.workerUrl);
    worker.unref();
    this.interactiveWorker = worker;

    worker.on("message", (msg: MoveWorkerResponse) => {
      // Ignore progress messages on the interactive worker (Phase A only awaits completion)
      if (!("ok" in msg)) {
        return;
      }

      const task = this.pendingInteractiveTasks.get(msg.id);
      if (!task || task.worker !== worker) return;
      this.pendingInteractiveTasks.delete(msg.id);
      if (task.timer) clearTimeout(task.timer);
      this.updateInteractiveWorkerRef();

      if (msg.ok) {
        task.resolve(msg.result);
      } else {
        if (msg.isRepoMissing) {
          task.reject(new git.RepoMissingError(msg.error));
        } else {
          task.reject(new Error(msg.error));
        }
      }
    });

    worker.on("error", (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.handleInteractiveWorkerFailure(
        worker,
        new Error(`Move detection interactive worker error: ${message}`),
      );
    });

    worker.on("exit", (code) => {
      this.handleInteractiveWorkerFailure(
        worker,
        new Error(`Move detection interactive worker exited with code ${code}`),
      );
    });

    this.updateInteractiveWorkerRef();
    return worker;
  }

  private handleInteractiveWorkerFailure(failedWorker: Worker, error: Error): void {
    if (this.interactiveWorker === failedWorker) {
      this.interactiveWorker = null;
    }
    for (const [id, task] of Array.from(this.pendingInteractiveTasks.entries())) {
      if (task.worker === failedWorker) {
        if (task.timer) clearTimeout(task.timer);
        task.reject(error);
        this.pendingInteractiveTasks.delete(id);
      }
    }
    this.updateInteractiveWorkerRef();
  }

  private handleInteractiveTaskTimeout(timedOutId: number, timeoutMs: number): void {
    const timedOutTask = this.pendingInteractiveTasks.get(timedOutId);
    if (!timedOutTask) return;
    this.pendingInteractiveTasks.delete(timedOutId);

    const failedWorker = timedOutTask.worker;
    if (this.interactiveWorker === failedWorker) {
      this.interactiveWorker = null;
    }
    void failedWorker.terminate();

    timedOutTask.reject(new Error(`Move detection timed out after ${timeoutMs}ms`));

    // Reschedule non-expired collateral tasks on replacement interactive worker
    const collateralTasks: Array<[number, PendingInteractiveTask]> = [];
    for (const [id, task] of this.pendingInteractiveTasks.entries()) {
      if (task.worker === failedWorker) {
        collateralTasks.push([id, task]);
      }
    }

    for (const [id, task] of collateralTasks) {
      if (task.timer) {
        clearTimeout(task.timer);
        task.timer = undefined;
      }
      const remainingMs = task.deadline - Date.now();
      if (!task.retried && remainingMs > 0 && !this.isTerminated) {
        task.retried = true;
        const replacementWorker = this.ensureInteractiveWorker();
        task.worker = replacementWorker;
        task.timer = setTimeout(() => {
          this.handleInteractiveTaskTimeout(id, task.timeoutMs);
        }, remainingMs);

        try {
          const msg: MoveWorkerDetectRequest = {
            id,
            type: "detect",
            repoDir: task.options.repoDir,
            baseRev: task.options.baseRev,
            headRev: task.options.headRev,
            ...(task.options.whitespaceMode === "hidden" ? { whitespaceMode: "hidden" } : {}),
            options: task.detectOptions,
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
          replacementWorker.postMessage(msg);
        } catch (err) {
          this.pendingInteractiveTasks.delete(id);
          if (task.timer) clearTimeout(task.timer);
          task.reject(err instanceof Error ? err : new Error(String(err)));
        }
      } else {
        this.pendingInteractiveTasks.delete(id);
        if (remainingMs <= 0) {
          task.reject(new Error("Move detection timed out"));
        } else {
          task.reject(new Error("Move detection worker terminated after timeout"));
        }
      }
    }

    this.updateInteractiveWorkerRef();
  }

  private dispatchInteractiveTask(
    options: DetectMovesScopeOptions,
    detectOptions: MoveDetectionOptions & { maxFiles?: number; cpuBurnMs?: number },
    timeoutMs: number,
  ): Promise<{
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }> {
    if (this.isTerminated) {
      return Promise.reject(new Error("MoveService terminated"));
    }

    const deadline = Date.now() + timeoutMs;
    const worker = this.ensureInteractiveWorker();

    return new Promise((resolve, reject) => {
      const id = this.nextTaskId++;
      let timer: NodeJS.Timeout | undefined;

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.handleInteractiveTaskTimeout(id, timeoutMs);
        }, timeoutMs);
      }

      this.pendingInteractiveTasks.set(id, {
        worker,
        baseRev: options.baseRev,
        headRev: options.headRev,
        options,
        detectOptions,
        timeoutMs,
        resolve,
        reject,
        timer,
        deadline,
        retried: false,
      });

      this.updateInteractiveWorkerRef();

      try {
        const msg: MoveWorkerDetectRequest = {
          id,
          type: "detect",
          repoDir: options.repoDir,
          baseRev: options.baseRev,
          headRev: options.headRev,
          ...(options.whitespaceMode === "hidden" ? { whitespaceMode: "hidden" } : {}),
          options: detectOptions,
        };
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
        worker.postMessage(msg);
      } catch (err) {
        this.pendingInteractiveTasks.delete(id);
        if (timer) clearTimeout(timer);
        this.updateInteractiveWorkerRef();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /* --------------------------------------------------------------------------
   * Background Worker Lifecycle (Dedicated to Phase B & cancellable on scope change)
   * -------------------------------------------------------------------------- */

  private updateBackgroundWorkerRef(): void {
    if (!this.backgroundWorker) return;
    if (this.activeBackgroundTask !== null) {
      this.backgroundWorker.ref();
    } else {
      this.backgroundWorker.unref();
    }
  }

  private extractProgress(
    msg: Record<string, unknown>,
  ): { id?: number; progress: MoveDetectionProgress } | null {
    // Case 1: msg.progress = { moves: [...], pass: 1|2|3 }
    if ("progress" in msg && isRecord(msg.progress) && Array.isArray(msg.progress.moves)) {
      const p = msg.progress;
      const pass = p.pass === 1 || p.pass === 2 || p.pass === 3 ? p.pass : 1;
      // oxlint-disable-next-line no-unsafe-type-assertion -- worker message boundary
      const moves = p.moves as CodeMove[];
      return {
        id: typeof msg.id === "number" ? msg.id : undefined,
        progress: {
          moves,
          pass,
        },
      };
    }

    // Case 2: msg.type === "progress" and msg.moves = [...]
    if (msg.type === "progress" && Array.isArray(msg.moves)) {
      const pass = msg.pass === 1 || msg.pass === 2 || msg.pass === 3 ? msg.pass : 1;
      // oxlint-disable-next-line no-unsafe-type-assertion -- worker message boundary
      const moves = msg.moves as CodeMove[];
      return {
        id: typeof msg.id === "number" ? msg.id : undefined,
        progress: {
          moves,
          pass,
        },
      };
    }

    return null;
  }

  private ensureBackgroundWorker(): Worker {
    if (this.isTerminated) {
      throw new Error("MoveService terminated");
    }

    if (this.backgroundWorker) {
      this.updateBackgroundWorkerRef();
      return this.backgroundWorker;
    }

    const worker = new Worker(this.workerUrl);
    worker.unref();
    this.backgroundWorker = worker;

    worker.on("message", (msg: unknown) => {
      if (!isRecord(msg)) return;

      // 1. Check if this is a progress checkpoint message
      const progressData = this.extractProgress(msg);
      if (progressData) {
        this.handleProgressMessage(progressData);
        return;
      }

      // 2. Otherwise completion / error message
      if (typeof msg.id !== "number") return;
      const task = this.activeBackgroundTask;
      if (!task || task.worker !== worker || task.id !== msg.id) return;
      this.activeBackgroundTask = null;
      if (task.timer) clearTimeout(task.timer);
      this.updateBackgroundWorkerRef();

      if ("ok" in msg && msg.ok === true && isWorkerSuccessResult(msg.result)) {
        task.resolve(msg.result);
      } else {
        const errorMsg =
          "error" in msg && typeof msg.error === "string" ? msg.error : "Unknown worker error";
        if ("isRepoMissing" in msg && msg.isRepoMissing === true) {
          task.reject(new git.RepoMissingError(errorMsg));
        } else {
          task.reject(new Error(errorMsg));
        }
      }
    });

    worker.on("error", (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.handleBackgroundWorkerFailure(
        worker,
        new Error(`Move detection background worker error: ${message}`),
      );
    });

    worker.on("exit", (code) => {
      this.handleBackgroundWorkerFailure(
        worker,
        new Error(`Move detection background worker exited with code ${code}`),
      );
    });

    this.updateBackgroundWorkerRef();
    return worker;
  }

  private handleBackgroundWorkerFailure(failedWorker: Worker, error: Error): void {
    if (this.backgroundWorker === failedWorker) {
      this.backgroundWorker = null;
    }
    if (this.activeBackgroundTask && this.activeBackgroundTask.worker === failedWorker) {
      if (this.activeBackgroundTask.timer) clearTimeout(this.activeBackgroundTask.timer);
      this.activeBackgroundTask.cancelOutline?.();
      this.activeBackgroundTask.reject(error);
      this.activeBackgroundTask = null;
    }
    this.updateBackgroundWorkerRef();
  }

  /**
   * Terminate the background worker thread immediately.
   * Kills any in-flight synchronous JavaScript execution in the worker thread,
   * freeing CPU resources immediately when the reviewer changes scope.
   */
  private terminateBackgroundWorker(): void {
    this.cancelProgressNotification();

    if (this.backgroundWorker) {
      const workerToKill = this.backgroundWorker;
      this.backgroundWorker = null;

      if (this.activeBackgroundTask && this.activeBackgroundTask.worker === workerToKill) {
        if (this.activeBackgroundTask.timer) clearTimeout(this.activeBackgroundTask.timer);
        this.activeBackgroundTask.cancelOutline?.();
        this.activeBackgroundTask.reject(new Error("Background worker terminated on scope change"));
        this.activeBackgroundTask = null;
      }
      this.updateBackgroundWorkerRef();
      void workerToKill.terminate();
    }
    this.activePhaseB = null;
    this.notifyPhaseBIdle();
  }

  private notifyPhaseBIdle(): void {
    const waiters = this.phaseBWaiters;
    this.phaseBWaiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }

  private waitForInteractivePhaseB(): Promise<void> {
    if (this.activePhaseB === null) return Promise.resolve();
    return new Promise((resolve) => {
      this.phaseBWaiters.push(resolve);
    });
  }

  /**
   * Acquires outlines via `this.outlinesFor` with a progress-aware inactivity
   * deadline (`inactivityMs`): the timer resets each time a file's outline
   * completes (`onProgress`), and only rejects with
   * `OutlineAcquisitionTimeoutError` when no progress occurs for `inactivityMs`.
   */
  private acquireOutlines(
    repoDir: string,
    baseRev: string,
    headRev: string,
    inactivityMs: number,
    onRegisterCancel?: (cancel: () => void) => void,
  ): Promise<MoveOutlinesMap | undefined> {
    if (!this.outlinesFor) return Promise.resolve(undefined);
    return new Promise<MoveOutlinesMap | undefined>((resolve, reject) => {
      let settled = false;
      let timer: MoveTimerHandle | undefined;

      const clearInactivityTimer = (): void => {
        if (timer !== undefined) {
          this.clearTimer(timer);
          timer = undefined;
        }
      };

      const armInactivityTimer = (): void => {
        if (settled || inactivityMs <= 0) return;
        clearInactivityTimer();
        timer = this.setTimer(() => {
          timer = undefined;
          if (settled) return;
          settled = true;
          reject(new OutlineAcquisitionTimeoutError(inactivityMs));
        }, inactivityMs);
        timer.unref?.();
      };

      onRegisterCancel?.(() => {
        if (settled) return;
        settled = true;
        clearInactivityTimer();
        reject(new Error("Outline acquisition cancelled"));
      });

      armInactivityTimer();

      const onProgress = (): void => {
        if (!settled) {
          armInactivityTimer();
        }
      };

      Promise.resolve()
        .then(() => this.outlinesFor!(repoDir, baseRev, headRev, onProgress))
        .then(
          (outlines) => {
            if (settled) return;
            settled = true;
            clearInactivityTimer();
            resolve(outlines);
          },
          (err: unknown) => {
            if (settled) return;
            settled = true;
            clearInactivityTimer();
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
    });
  }

  private dispatchBackgroundTask(
    options: DetectMovesScopeOptions,
    detectOptions: MoveDetectionOptions & { maxFiles?: number; cpuBurnMs?: number },
    timeoutMs: number,
    cacheKey: string,
    repo: MoveCacheKey,
  ): Promise<{
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }> {
    if (this.isTerminated) {
      return Promise.reject(new Error("MoveService terminated"));
    }

    const worker = this.ensureBackgroundWorker();

    return new Promise((resolve, reject) => {
      const id = this.nextTaskId++;

      this.activeBackgroundTask = {
        id,
        worker,
        cacheKey,
        repo,
        options,
        resolve,
        reject,
      };

      this.updateBackgroundWorkerRef();

      const postToWorker = (outlines?: MoveOutlinesMap): void => {
        if (this.isTerminated || this.activeBackgroundTask?.id !== id) return;
        let timer: NodeJS.Timeout | undefined;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            this.terminateBackgroundWorker();
            reject(new Error(`Background move detection timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          this.activeBackgroundTask.timer = timer;
        }
        try {
          const msg: MoveWorkerDetectRequest = {
            id,
            type: "detect",
            repoDir: options.repoDir,
            baseRev: options.baseRev,
            headRev: options.headRev,
            ...(options.whitespaceMode === "hidden" ? { whitespaceMode: "hidden" } : {}),
            options: detectOptions,
            ...(outlines ? { outlines } : {}),
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
          worker.postMessage(msg);
        } catch (err) {
          this.activeBackgroundTask = null;
          if (timer) clearTimeout(timer);
          this.updateBackgroundWorkerRef();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      if (this.outlinesFor) {
        const outlineInactivityMs =
          options.outlineTimeoutMs ?? this.outlineTimeoutMs ?? DEFAULT_OUTLINE_INACTIVITY_MS;
        this.acquireOutlines(
          options.repoDir,
          options.baseRev,
          options.headRev,
          outlineInactivityMs,
          (cancel) => {
            if (this.activeBackgroundTask?.id === id) {
              this.activeBackgroundTask.cancelOutline = cancel;
            }
          },
        ).then(
          (outlines) => {
            if (this.activeBackgroundTask?.id === id) {
              this.activeBackgroundTask.cancelOutline = undefined;
            }
            postToWorker(outlines);
          },
          (err: unknown) => {
            if (this.activeBackgroundTask?.id === id) {
              this.activeBackgroundTask.cancelOutline = undefined;
              if (this.activeBackgroundTask.timer) clearTimeout(this.activeBackgroundTask.timer);
              this.activeBackgroundTask = null;
              this.updateBackgroundWorkerRef();
            }
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      } else {
        postToWorker(undefined);
      }
    });
  }

  /* --------------------------------------------------------------------------
   * Progress Checkpoint Handling & Monotonicity
   * -------------------------------------------------------------------------- */

  /**
   * Consumes a progress message from the active Phase B background run.
   * Updates in-memory and on-disk caches with complete: false, strictly enforcing monotonicity.
   */
  handleProgress(progress: MoveDetectionProgress): void {
    if (!this.activeBackgroundTask) return;
    this.handleProgressMessage({
      id: this.activeBackgroundTask.id,
      progress,
    });
  }

  /**
   * Completes the active background task directly (useful for tests simulating worker completions).
   */
  completeBackgroundRun(result: {
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }): void {
    if (!this.activeBackgroundTask) return;
    const task = this.activeBackgroundTask;
    this.activeBackgroundTask = null;
    if (task.timer) clearTimeout(task.timer);
    this.updateBackgroundWorkerRef();
    task.resolve(result);
  }

  private handleProgressMessage(progressData: {
    id?: number;
    progress: MoveDetectionProgress;
  }): void {
    if (this.isTerminated || !this.activeBackgroundTask || !this.activePhaseB) {
      return;
    }

    if (progressData.id !== undefined && progressData.id !== this.activeBackgroundTask.id) {
      return; // Progress for an old or superseded task
    }

    const { options, repo, cacheKey } = this.activeBackgroundTask;
    const progress = progressData.progress;
    const existing = this.cache.peek(cacheKey)?.value;

    const partialResponse: MovesResponse = {
      base: options.baseRev,
      head: options.headRev,
      moves: progress.moves,
      limited: false,
      complete: false,
      skippedFiles: existing?.skippedFiles ?? 0,
      skippedPaths: existing?.skippedPaths ?? [],
    };

    const seq = this.nextScopeSeq(cacheKey);

    // 1. Update in-memory cache enforcing sequence monotonicity and complete guard
    const updatedMem = this.setMemoryCache(cacheKey, partialResponse, seq);

    // 2. Persist to on-disk cache (tagged complete: false, enforcing sequence monotonicity)
    if (!this.hasCustomOptions(options.options)) {
      this.moveCache.write(
        repo,
        options.baseRev,
        options.headRev,
        DETECTOR_VERSION,
        {
          ...partialResponse,
          seq,
        },
        options.whitespaceMode ?? "shown",
      );
    }

    // 3. Publish move-index-updated event with burst coalescing (respecting notify: false)
    if (options.notify !== false && updatedMem) {
      this.scheduleProgressNotification(options);
    }
  }

  private scheduleProgressNotification(options: DetectMovesScopeOptions): void {
    if (options.notify === false || this.isTerminated) return;
    const prRef = options.prRef;
    if (!prRef) return;

    const event: ChangeEventBody<"move-index-updated"> = {
      scope: options.scopeParam ?? "head",
      base: options.baseRev,
      head: options.headRev,
      ...(options.whitespaceMode === "hidden" ? { mode: "hidden" } : {}),
    };

    this.pendingProgressEvent = {
      event,
      change: prRef,
      publish: options.publish ?? this.publisher,
    };

    if (this.progressNotificationDelayMs === 0) {
      const { event: ev, change, publish } = this.pendingProgressEvent;
      this.pendingProgressEvent = undefined;
      this.emitEvent(ev, change, publish);
      return;
    }

    if (!this.progressNotifyTimer) {
      this.progressNotifyTimer = setTimeout(() => {
        this.progressNotifyTimer = undefined;
        if (this.pendingProgressEvent && !this.isTerminated) {
          const { event: ev, change, publish } = this.pendingProgressEvent;
          this.pendingProgressEvent = undefined;
          this.emitEvent(ev, change, publish);
        }
      }, this.progressNotificationDelayMs).unref();
    }
  }

  private cancelProgressNotification(): void {
    if (this.progressNotifyTimer) {
      clearTimeout(this.progressNotifyTimer);
      this.progressNotifyTimer = undefined;
    }
    this.pendingProgressEvent = undefined;
  }

  private emitEvent(
    event: ChangeEventBody<"move-index-updated">,
    change: ChangeRef,
    customPublisher?: MoveEventPublisher,
  ): void {
    const publisher = customPublisher ?? this.publisher;
    if (publisher) {
      try {
        void publisher(event, change);
      } catch {
        // Event emission is best-effort
      }
    } else {
      try {
        publishMoveIndexUpdated(change, event);
      } catch {
        // Event emission is best-effort
      }
    }
  }

  /* --------------------------------------------------------------------------
   * Cache & Orchestration
   * -------------------------------------------------------------------------- */

  private nextScopeSeq(cacheKey: string): number {
    const current = this.scopeSequences.get(cacheKey) ?? 0;
    const next = current + 1;
    this.scopeSequences.set(cacheKey, next);
    return next;
  }

  private getScopeSeq(cacheKey: string): number {
    return this.scopeSequences.get(cacheKey) ?? 0;
  }

  /**
   * Sets in-memory cache, enforcing sequence-based ordering:
   * - An incomplete result (complete: false) can never replace a complete result (complete: true).
   * - A stale out-of-order write with an older sequence cannot overwrite a newer sequence.
   * Move count is never compared; a newer consolidated run may legitimately have fewer moves.
   */
  private setMemoryCache(key: string, res: MovesResponse, seq?: number): boolean {
    const existing = this.cache.peek(key)?.value;
    if (existing) {
      if (existing.complete && !res.complete) {
        return false;
      }
      if (typeof seq === "number") {
        const currentSeq = this.getScopeSeq(key);
        if (seq < currentSeq) {
          return false;
        }
      }
    }
    if (typeof seq === "number") {
      const currentSeq = this.getScopeSeq(key);
      if (seq > currentSeq) {
        this.scopeSequences.set(key, seq);
      }
    }
    this.cache.put(key, { kind: "ok", value: res });
    this.knownKeys.delete(key);
    this.knownKeys.add(key);
    while (this.knownKeys.size > this.maxCacheEntries) {
      const oldest = this.knownKeys.values().next().value;
      if (!oldest) break;
      this.knownKeys.delete(oldest);
    }
    return true;
  }

  private hasCustomOptions(
    options?: MoveDetectionOptions & {
      maxFiles?: number;
      cpuBurnMs?: number;
      phaseBCpuBurnMs?: number;
    },
  ): boolean {
    if (!options) return false;
    const { cpuBurnMs: _1, phaseBCpuBurnMs: _2, ...rest } = options;
    return Object.keys(rest).length > 0;
  }

  private triggerPhaseBIfNeeded(
    options: DetectMovesScopeOptions,
    repo: MoveCacheKey,
    cacheKey: string,
  ): void {
    if (this.isTerminated) return;

    // If cache already has the final complete result, nothing to do
    const cached = this.cache.peek(cacheKey)?.value;
    if (cached?.complete) return;

    const isCustom = this.hasCustomOptions(options.options);

    // Check if on-disk cache already has complete result (only for canonical options)
    if (!isCustom) {
      const disk = this.moveCache.read(
        repo,
        options.baseRev,
        options.headRev,
        DETECTOR_VERSION,
        options.whitespaceMode ?? "shown",
      );
      if (disk?.complete) {
        this.setMemoryCache(cacheKey, disk);
        return;
      }
    }

    // Scope change termination:
    // If a Phase B is currently running for a DIFFERENT scope, terminate the background worker
    // immediately to stop burning CPU on a scope the reviewer has left.
    if (this.activePhaseB !== null) {
      if (this.activePhaseB.cacheKey === cacheKey) {
        return; // Already actively processing this exact scope
      }
      // Different scope: terminate the background worker and start Phase B for the new scope
      this.terminateBackgroundWorker();
    }

    void this.runPhaseB(options, repo, cacheKey);
  }

  private async runPhaseB(
    options: DetectMovesScopeOptions,
    repo: MoveCacheKey,
    cacheKey: string,
  ): Promise<void> {
    if (this.isTerminated) return;

    this.activePhaseB = { cacheKey };

    try {
      const mergedOptions: MoveDetectionOptions & {
        maxFiles?: number;
        cpuBurnMs?: number;
      } = {
        ...PHASE_B_OPTIONS,
        ...options.options,
        ...(options.options?.phaseBCpuBurnMs ? { cpuBurnMs: options.options.phaseBCpuBurnMs } : {}),
      };
      const timeoutMs = options.timeoutMs ?? Math.max(PHASE_B_OPTIONS.maxTimeMs, 30_000);

      const res = await this.dispatchBackgroundTask(
        options,
        mergedOptions,
        timeoutMs,
        cacheKey,
        repo,
      );
      if (this.isTerminated || this.activePhaseB?.cacheKey !== cacheKey) return;

      const finalResponse: MovesResponse = {
        base: options.baseRev,
        head: options.headRev,
        moves: res.moves,
        // Final phase: a ceiling hit here IS a real shortfall, unlike a curtailed phase A.
        limited: res.curtailed,
        complete: true,
        skippedFiles: res.skippedFiles,
        skippedPaths: res.skippedPaths,
      };

      const seq = this.nextScopeSeq(cacheKey);

      // 1. Update in-memory cache
      this.setMemoryCache(cacheKey, finalResponse, seq);

      // 2. Update on-disk cache with complete: true (only for canonical options)
      if (!this.hasCustomOptions(options.options)) {
        this.moveCache.write(
          repo,
          options.baseRev,
          options.headRev,
          DETECTOR_VERSION,
          {
            ...finalResponse,
            seq,
          },
          options.whitespaceMode ?? "shown",
        );
      }

      // 3. Cancel any pending progress notification and publish final event if notify !== false
      this.cancelProgressNotification();
      if (options.notify !== false) {
        const prRef = options.prRef;
        if (!prRef) {
          console.warn(
            `[MoveService] Scope ${options.baseRev}..${options.headRev} in ${options.repoDir} completed Phase B without a prRef; skipping move-index-updated broadcast.`,
          );
          return;
        }
        const event: ChangeEventBody<"move-index-updated"> = {
          scope: options.scopeParam ?? "head",
          base: options.baseRev,
          head: options.headRev,
          ...(options.whitespaceMode === "hidden" ? { mode: "hidden" } : {}),
        };

        this.emitEvent(event, prRef, options.publish);
      }
    } catch {
      // Phase B failures in background do not crash the session or reject Phase A
    } finally {
      if (this.activePhaseB?.cacheKey === cacheKey) {
        this.activePhaseB = null;
        this.notifyPhaseBIdle();
      }
    }
  }

  /**
   * Detect code moves across the review scope (baseRev..headRev) outside the HTTP event loop.
   *
   * Two-phase orchestration with separate interactive & background workers:
   * 1. Warm disk cache serves immediately without spawning a worker.
   * 2. Otherwise runs Phase A immediately on the dedicated interactive worker and returns with
   *    complete: false (limited is always false). Interactive worker never queues behind Phase B.
   * 3. Starts Phase B in background on the dedicated background worker.
   *    Streams progress checkpoints at pass boundaries, persisting partial results to disk tagged
   *    complete: false and publishing move-index-updated (burst coalesced).
   *    If a new scope arrives while Phase B is running, the background worker is terminated immediately
   *    to halt CPU burn on the abandoned scope, retaining partial results on disk.
   * 4. Once Phase B completes, replaces cached entry with complete: true and publishes final event.
   * 5. Requests arriving while Phase B is running return Phase A or partial results immediately.
   */
  async getMoves(options: DetectMovesScopeOptions): Promise<MovesResponse> {
    if (this.isTerminated) {
      throw new Error("MoveService terminated");
    }

    const whitespaceMode = options.whitespaceMode ?? "shown";
    const repo = await this.resolveRepoName(options.repoDir, options.repo, options.prRef);
    const key = this.getCacheKey(
      options.repoDir,
      options.baseRev,
      options.headRev,
      options.options,
      whitespaceMode,
    );

    // 1. Check in-memory bounded cache
    const cached = this.cache.peek(key)?.value;
    if (cached) {
      if (!cached.complete) {
        this.triggerPhaseBIfNeeded(options, repo, key);
      }
      return cached;
    }

    const isCustom = this.hasCustomOptions(options.options);

    // 2. Check on-disk cache before spawning any work (only for canonical options)
    if (!isCustom) {
      const diskEntry = this.moveCache.read(
        repo,
        options.baseRev,
        options.headRev,
        DETECTOR_VERSION,
        whitespaceMode,
      );
      if (diskEntry) {
        const diskSeq =
          "seq" in diskEntry && typeof diskEntry.seq === "number" ? diskEntry.seq : undefined;
        if (typeof diskSeq === "number") {
          this.scopeSequences.set(key, Math.max(this.getScopeSeq(key), diskSeq));
        }
        this.setMemoryCache(key, diskEntry, diskSeq);
        if (diskEntry.complete) {
          // If a background Phase B is burning CPU on a different scope, terminate it now
          if (this.activePhaseB !== null && this.activePhaseB.cacheKey !== key) {
            this.terminateBackgroundWorker();
          }
          // Warm complete disk cache hit: serves immediately without spawning a worker!
          return diskEntry;
        }
        // Tagged incomplete entry from earlier Phase A or partial Phase B progress:
        // return immediately and resume/trigger Phase B
        this.triggerPhaseBIfNeeded(options, repo, key);
        return diskEntry;
      }
    }

    // 3. In-flight deduplication (for Phase A)
    const existing = this.inFlight.get(key);
    if (existing) {
      return await existing;
    }

    // 4. Run Phase A on dedicated interactive worker (Phase A sends no outlines)
    const phaseAOptions: MoveDetectionOptions & { maxFiles?: number } = {
      ...PHASE_A_OPTIONS,
      ...options.options,
    };
    const phaseATimeout = options.timeoutMs ?? this.defaultTimeoutMs;

    const promise = this.dispatchInteractiveTask(options, phaseAOptions, phaseATimeout)
      .then((res) => {
        // While complete is false, limited is ALWAYS false (Phase A curtailed is by design)
        const phaseAResponse: MovesResponse = {
          base: options.baseRev,
          head: options.headRev,
          moves: res.moves,
          limited: false,
          complete: false,
          skippedFiles: res.skippedFiles,
          skippedPaths: res.skippedPaths,
        };

        const seq = this.nextScopeSeq(key);

        // Cache Phase A result in memory (enforcing sequence monotonicity)
        this.setMemoryCache(key, phaseAResponse, seq);

        // Persist tagged incomplete result to disk (only for canonical options)
        if (!isCustom) {
          this.moveCache.write(
            repo,
            options.baseRev,
            options.headRev,
            DETECTOR_VERSION,
            {
              ...phaseAResponse,
              seq,
            },
            whitespaceMode,
          );
        }

        // Schedule Phase B on dedicated background worker
        this.triggerPhaseBIfNeeded(options, repo, key);

        return phaseAResponse;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return await promise;
  }

  /**
   * Fetches the original and destination line content for an indexed move on demand.
   * Uses checked asynchronous bounded blob loading. Rejects if revisions do not match
   * current scope (stale protection), if move id is unknown, or if file slice is missing/short.
   */
  async getMoveComparison(options: CompareMoveOptions): Promise<MoveComparisonResponse> {
    if (this.isTerminated) {
      throw new Error("MoveService terminated");
    }

    // Stale revision protection: expected revisions must match current scope
    if (options.expectedBase !== options.baseRev || options.expectedHead !== options.headRev) {
      throw new StaleScopeError(
        `stale revisions: expected base=${options.expectedBase}, head=${options.expectedHead} but current scope is base=${options.baseRev}, head=${options.headRev}`,
      );
    }

    // Retrieve moves for this scope (uses cache/in-flight)
    const movesResult = await this.getMoves({
      repoDir: options.repoDir,
      baseRev: options.baseRev,
      headRev: options.headRev,
      ...(options.whitespaceMode ? { whitespaceMode: options.whitespaceMode } : {}),
      ...(options.prRef ? { prRef: options.prRef } : {}),
      ...(options.scopeParam !== undefined ? { scopeParam: options.scopeParam } : {}),
      ...(options.notify !== undefined ? { notify: options.notify } : {}),
    });

    const move = movesResult.moves.find((m) => m.id === options.id);
    if (!move) {
      throw new MoveNotFoundError(options.id);
    }

    return await this.buildMoveComparison({
      repoDir: options.repoDir,
      baseRev: options.baseRev,
      headRev: options.headRev,
      move,
    });
  }

  /**
   * Builds the comparison response for a single move by loading the source and target slices.
   */
  async buildMoveComparison(options: {
    repoDir: string;
    baseRev: string;
    headRev: string;
    move: CodeMove;
  }): Promise<MoveComparisonResponse> {
    const [sourceLines, targetLines] = await Promise.all([
      this.getFileSliceAsync(
        options.repoDir,
        options.baseRev,
        options.move.source.path,
        options.move.source.startLine,
        options.move.source.endLine,
      ),
      this.getFileSliceAsync(
        options.repoDir,
        options.headRev,
        options.move.target.path,
        options.move.target.startLine,
        options.move.target.endLine,
      ),
    ]);

    return {
      base: options.baseRev,
      head: options.headRev,
      move: options.move,
      sourceLines,
      targetLines,
    };
  }

  private getPairKey(repoDir: string, baseRev: string, headRev: string): string {
    return `${repoDir}::${baseRev}::${headRev}`;
  }

  private isHistoricalFailed(key: string, headRev: string, generation?: number): boolean {
    const failure = this.failedHistorical.get(key);
    if (!failure) return false;
    if (failure.headRev !== headRev) {
      this.failedHistorical.delete(key);
      return false;
    }
    if (
      generation !== undefined &&
      failure.generation !== undefined &&
      generation > failure.generation
    ) {
      this.failedHistorical.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Peek the cached moves result for a revision pair from memory or disk without starting work.
   * `prRef` names the change whose disk cache is read (a local change's own namespace).
   */
  async peek(
    pair: {
      repoDir: string;
      baseRev: string;
      headRev: string;
      whitespaceMode?: WhitespaceMode;
      prRef?: ChangeRef;
    },
    options?: { allowIncomplete?: boolean },
  ): Promise<MovesResponse | null> {
    const allowIncomplete = options?.allowIncomplete === true;
    const whitespaceMode = pair.whitespaceMode ?? "shown";
    const key = this.getCacheKey(
      pair.repoDir,
      pair.baseRev,
      pair.headRev,
      undefined,
      whitespaceMode,
    );
    const mem = this.cache.peek(key)?.value;
    if (mem && (allowIncomplete || mem.complete)) {
      return mem;
    }
    const repo = await this.resolveRepoName(pair.repoDir, undefined, pair.prRef);
    const disk = this.moveCache.read(
      repo,
      pair.baseRev,
      pair.headRev,
      DETECTOR_VERSION,
      whitespaceMode,
    );
    if (disk && (allowIncomplete || disk.complete)) {
      const diskSeq = "seq" in disk && typeof disk.seq === "number" ? disk.seq : undefined;
      this.setMemoryCache(key, disk, diskSeq);
      return disk;
    }
    return null;
  }

  async historicalStatus(
    pair: { repoDir: string; baseRev: string; headRev: string; prRef?: ChangeRef },
    generation?: number,
  ): Promise<"cached" | "queued" | "running" | "failed"> {
    if ((await this.peek(pair)) !== null) return "cached";
    const key = this.getPairKey(pair.repoDir, pair.baseRev, pair.headRev);
    if (this.runningHistoricalKey === key) return "running";
    if (this.historicalQueue.some((j) => j.key === key)) return "queued";
    if (this.isHistoricalFailed(key, pair.headRev, generation)) return "failed";
    return "queued";
  }

  async enqueueHistorical(options: {
    repoDir: string;
    baseRev: string;
    headRev: string;
    prRef?: ChangeRef;
    publish?: MoveEventPublisher;
    generation?: number;
  }): Promise<void> {
    if (this.isTerminated) return;
    // The one await: every check below runs after it and before the push, so
    // two concurrent calls still enqueue the pair once.
    if ((await this.peek(options)) !== null) return;
    if (this.isTerminated) return;
    const key = this.getPairKey(options.repoDir, options.baseRev, options.headRev);
    if (this.isHistoricalFailed(key, options.headRev, options.generation)) return;
    if (this.runningHistoricalKey === key) return;

    const existing = this.historicalQueue.find((j) => j.key === key);
    if (existing) {
      if (options.prRef) existing.prRef = options.prRef;
      if (options.publish) existing.publish = options.publish;
      return;
    }

    if (
      this.historicalBudgetStart === null &&
      this.historicalQueue.length === 0 &&
      this.runningHistoricalKey === null
    ) {
      this.historicalBudgetStart = Date.now();
    }

    this.historicalQueue.push({
      key,
      repoDir: options.repoDir,
      baseRev: options.baseRev,
      headRev: options.headRev,
      prRef: options.prRef,
      publish: options.publish,
      generation: options.generation,
    });

    void this.processHistoricalQueue();
  }

  historicalIdle(): Promise<void> {
    if (
      this.historicalQueue.length === 0 &&
      this.runningHistoricalKey === null &&
      !this.isProcessingHistorical
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.historicalIdleResolvers.push(resolve);
    });
  }

  private updateHistoricalWorkerRef(): void {
    if (!this.historicalWorker) return;
    if (this.activeHistoricalTask !== null) {
      this.historicalWorker.ref();
    } else {
      this.historicalWorker.unref();
    }
  }

  private ensureHistoricalWorker(): Worker {
    if (this.isTerminated) {
      throw new Error("MoveService terminated");
    }

    if (this.historicalWorker) {
      this.updateHistoricalWorkerRef();
      return this.historicalWorker;
    }

    const worker = new Worker(this.workerUrl);
    worker.unref();
    this.historicalWorker = worker;

    worker.on("message", (msg: unknown) => {
      if (!isRecord(msg)) return;
      if (typeof msg.id !== "number") return;
      if (!("ok" in msg)) return;
      const task = this.activeHistoricalTask;
      if (!task || task.worker !== worker || task.id !== msg.id) return;
      this.activeHistoricalTask = null;
      if (task.timer) clearTimeout(task.timer);
      this.updateHistoricalWorkerRef();

      if ("ok" in msg && msg.ok === true && isWorkerSuccessResult(msg.result)) {
        task.resolve(msg.result);
      } else {
        const errorMsg =
          "error" in msg && typeof msg.error === "string" ? msg.error : "Unknown worker error";
        if ("isRepoMissing" in msg && msg.isRepoMissing === true) {
          task.reject(new git.RepoMissingError(errorMsg));
        } else {
          task.reject(new Error(errorMsg));
        }
      }
    });

    worker.on("error", (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.handleHistoricalWorkerFailure(
        worker,
        new Error(`Move detection historical worker error: ${message}`),
      );
    });

    worker.on("exit", (code) => {
      this.handleHistoricalWorkerFailure(
        worker,
        new Error(`Move detection historical worker exited with code ${code}`),
      );
    });

    this.updateHistoricalWorkerRef();
    return worker;
  }

  private handleHistoricalWorkerFailure(failedWorker: Worker, error: Error): void {
    if (this.historicalWorker === failedWorker) {
      this.historicalWorker = null;
    }
    if (this.activeHistoricalTask && this.activeHistoricalTask.worker === failedWorker) {
      if (this.activeHistoricalTask.timer) clearTimeout(this.activeHistoricalTask.timer);
      this.activeHistoricalTask.reject(error);
      this.activeHistoricalTask = null;
    }
    this.updateHistoricalWorkerRef();
  }

  /** Stops the historical worker; resolves once it has exited (immediately when there is none). */
  private terminateHistoricalWorker(): Promise<number | void> {
    this.cancelHistoricalOutline?.();
    this.cancelHistoricalOutline = undefined;
    if (this.historicalWorker) {
      const workerToKill = this.historicalWorker;
      this.historicalWorker = null;
      if (this.activeHistoricalTask && this.activeHistoricalTask.worker === workerToKill) {
        if (this.activeHistoricalTask.timer) clearTimeout(this.activeHistoricalTask.timer);
        this.activeHistoricalTask.reject(new Error("Historical worker terminated"));
        this.activeHistoricalTask = null;
      }
      this.updateHistoricalWorkerRef();
      return workerToKill.terminate();
    }
    return Promise.resolve();
  }

  private dispatchHistoricalTask(
    job: { repoDir: string; baseRev: string; headRev: string },
    detectOptions: MoveDetectionOptions & { maxFiles?: number; cpuBurnMs?: number },
    timeoutMs: number,
    outlines?: MoveOutlinesMap,
  ): Promise<{
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  }> {
    if (this.isTerminated) {
      return Promise.reject(new Error("MoveService terminated"));
    }
    const worker = this.ensureHistoricalWorker();

    return new Promise((resolve, reject) => {
      const id = this.nextTaskId++;
      let timer: NodeJS.Timeout | undefined;

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          void this.terminateHistoricalWorker();
          reject(new Error(`Historical move detection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      this.activeHistoricalTask = {
        id,
        worker,
        timer,
        resolve,
        reject,
      };

      this.updateHistoricalWorkerRef();

      try {
        const msg: MoveWorkerDetectRequest = {
          id,
          type: "detect",
          repoDir: job.repoDir,
          baseRev: job.baseRev,
          headRev: job.headRev,
          options: detectOptions,
          ...(outlines ? { outlines } : {}),
        };
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
        worker.postMessage(msg);
      } catch (err) {
        this.activeHistoricalTask = null;
        if (timer) clearTimeout(timer);
        this.updateHistoricalWorkerRef();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async processHistoricalQueue(): Promise<void> {
    if (this.isProcessingHistorical || this.isTerminated) return;
    this.isProcessingHistorical = true;

    try {
      while (this.historicalQueue.length > 0 && !this.isTerminated) {
        while (this.activePhaseB !== null && !this.isTerminated) {
          await this.waitForInteractivePhaseB();
        }
        if (this.isTerminated) break;

        const now = Date.now();
        const budgetStart = this.historicalBudgetStart ?? now;
        const elapsed = now - budgetStart;
        const remainingBudgetMs = Math.max(0, PHASE_B_OPTIONS.maxTimeMs - elapsed);

        const job = this.historicalQueue.shift()!;
        this.runningHistoricalKey = job.key;

        if (remainingBudgetMs <= 0) {
          this.failedHistorical.set(job.key, {
            headRev: job.headRev,
            generation: job.generation,
          });
          this.runningHistoricalKey = null;
          continue;
        }

        if ((await this.peek(job)) !== null) {
          this.runningHistoricalKey = null;
          continue;
        }

        try {
          const outlineStart = Date.now();
          const outlineInactivityMs = this.outlineTimeoutMs ?? DEFAULT_OUTLINE_INACTIVITY_MS;
          const outlines = this.outlinesFor
            ? await this.acquireOutlines(
                job.repoDir,
                job.baseRev,
                job.headRev,
                outlineInactivityMs,
                (cancel) => {
                  this.cancelHistoricalOutline = cancel;
                },
              ).finally(() => {
                this.cancelHistoricalOutline = undefined;
                if (this.historicalBudgetStart !== null) {
                  this.historicalBudgetStart += Date.now() - outlineStart;
                }
              })
            : undefined;
          if (this.isTerminated) break;

          const afterOutlineNow = Date.now();
          const postOutlineBudgetMs = Math.max(
            0,
            PHASE_B_OPTIONS.maxTimeMs -
              (afterOutlineNow - (this.historicalBudgetStart ?? afterOutlineNow)),
          );
          if (postOutlineBudgetMs <= 0) {
            this.failedHistorical.set(job.key, {
              headRev: job.headRev,
              generation: job.generation,
            });
            this.runningHistoricalKey = null;
            continue;
          }

          const detectOptions: MoveDetectionOptions & {
            maxFiles?: number;
          } = {
            ...PHASE_B_OPTIONS,
            maxTimeMs: Math.min(PHASE_B_OPTIONS.maxTimeMs, postOutlineBudgetMs),
          };
          const timeoutMs = Math.min(PHASE_B_OPTIONS.maxTimeMs, postOutlineBudgetMs);

          const res = await this.dispatchHistoricalTask(job, detectOptions, timeoutMs, outlines);

          const finalResponse: MovesResponse = {
            base: job.baseRev,
            head: job.headRev,
            moves: res.moves,
            limited: res.curtailed,
            complete: true,
            skippedFiles: res.skippedFiles,
            skippedPaths: res.skippedPaths,
          };

          const cacheKey = this.getCacheKey(job.repoDir, job.baseRev, job.headRev);
          const repo = await this.resolveRepoName(job.repoDir, undefined, job.prRef);
          const seq = this.nextScopeSeq(cacheKey);

          this.setMemoryCache(cacheKey, finalResponse, seq);
          this.moveCache.write(repo, job.baseRev, job.headRev, DETECTOR_VERSION, {
            ...finalResponse,
            seq,
          });

          const publisher = job.publish ?? this.publisher;
          const prRef = job.prRef;
          if (prRef) {
            const event: ChangeEventBody<"move-index-updated"> = {
              scope: "head",
              base: job.baseRev,
              head: job.headRev,
            };
            this.emitEvent(event, prRef, publisher);
          }
        } catch (err) {
          // Outline acquisition inactivity timeouts are transient: leave the
          // scope out of failedHistorical so a subsequent trigger retries it.
          if (!(err instanceof OutlineAcquisitionTimeoutError)) {
            this.failedHistorical.set(job.key, {
              headRev: job.headRev,
              generation: job.generation,
            });
          }
        } finally {
          this.runningHistoricalKey = null;
        }
      }
    } finally {
      this.isProcessingHistorical = false;
      if (this.historicalQueue.length === 0 && this.runningHistoricalKey === null) {
        this.historicalBudgetStart = null;
        const resolvers = this.historicalIdleResolvers;
        this.historicalIdleResolvers = [];
        for (const resolve of resolvers) {
          resolve();
        }
      }
    }
  }

  /**
   * Checked asynchronous bounded blob loading.
   * Throws if Git cannot read the blob or if the requested slice is out of bounds/short.
   */
  private async getFileSliceAsync(
    dir: string,
    rev: string,
    path: string,
    startLine: number,
    endLine: number,
  ): Promise<string[]> {
    if (startLine < 1 || startLine > endLine) {
      throw new Error(`Invalid line range ${startLine}-${endLine} for ${path}`);
    }

    const { stdout } = await git.execGit(["-C", dir, "show", "--no-textconv", `${rev}:${path}`], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 5000,
      env: git.gitEnv(),
      encoding: "utf8",
    });

    const allLines = git.blobLineArray(stdout);
    if (endLine > allLines.length) {
      throw new Error(
        `File slice out of bounds for ${path} at ${rev}: requested lines ${startLine}-${endLine}, but file has only ${allLines.length} lines`,
      );
    }

    const lines = allLines.slice(startLine - 1, endLine);
    const expectedCount = endLine - startLine + 1;
    if (lines.length !== expectedCount) {
      throw new Error(
        `Incomplete line slice for ${path} at ${rev}: expected ${expectedCount} lines, got ${lines.length}`,
      );
    }

    return lines;
  }

  clearCache(repoDir?: string): void {
    if (!repoDir) {
      this.cache.clear();
      this.knownKeys.clear();
      this.failedHistorical.clear();
      return;
    }
    for (const key of Array.from(this.knownKeys)) {
      if (key.startsWith(`${repoDir}::`)) {
        this.cache.delete(key);
        this.knownKeys.delete(key);
      }
    }
    for (const key of Array.from(this.failedHistorical.keys())) {
      if (key.startsWith(`${repoDir}::`)) {
        this.failedHistorical.delete(key);
      }
    }
  }

  async terminate(): Promise<void> {
    this.isTerminated = true;
    this.cancelProgressNotification();
    this.terminateBackgroundWorker();
    const historicalExit = this.terminateHistoricalWorker();
    this.historicalQueue = [];
    this.runningHistoricalKey = null;
    this.historicalBudgetStart = null;
    this.cache.dispose();
    this.knownKeys.clear();
    this.inFlight.clear();
    this.scopeSequences.clear();
    this.failedHistorical.clear();
    this.notifyPhaseBIdle();

    const resolvers = this.historicalIdleResolvers;
    this.historicalIdleResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }

    const toTerminate: Promise<number | void>[] = [historicalExit];

    if (this.interactiveWorker) {
      const iw = this.interactiveWorker;
      this.interactiveWorker = null;
      this.handleInteractiveWorkerFailure(iw, new Error("MoveService terminated"));
      toTerminate.push(iw.terminate());
    }

    if (this.backgroundWorker) {
      const bw = this.backgroundWorker;
      this.backgroundWorker = null;
      this.handleBackgroundWorkerFailure(bw, new Error("MoveService terminated"));
      toTerminate.push(bw.terminate());
    }

    await Promise.all(toTerminate);
  }
}
