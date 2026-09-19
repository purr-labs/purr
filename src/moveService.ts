import { Worker } from "node:worker_threads";
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import * as git from "./git.ts";
import {
  DETECTOR_VERSION,
  PHASE_A_OPTIONS,
  PHASE_B_OPTIONS,
  type MoveDetectionOptions,
} from "./movedCode.ts";
import type {
  CodeMove,
  MoveComparisonResponse,
  MoveIndexUpdatedEvent,
  MovesResponse,
} from "@purr/api-types";
import type { MoveWorkerDetectRequest, MoveWorkerResponse } from "./moveWorker.ts";
import { MoveCache } from "./moveCache.ts";
import { publishMoveIndexUpdated } from "./events.ts";

const execFileAsync = promisify(execFile);
export { DETECTOR_VERSION };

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

export type MoveEventPublisher = (event: MoveIndexUpdatedEvent) => void | Promise<void>;

export interface DetectMovesScopeOptions {
  repoDir: string;
  baseRev: string;
  headRev: string;
  prRef?: { owner: string; repo: string; number: number };
  repo?: string;
  options?: MoveDetectionOptions & {
    maxFiles?: number;
    cpuBurnMs?: number;
    phaseBCpuBurnMs?: number;
  };
  timeoutMs?: number;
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
  prRef?: { owner: string; repo: string; number: number };
  notify?: boolean;
}

export interface MoveServiceOptions {
  workerUrl?: URL | string;
  timeoutMs?: number;
  maxCacheEntries?: number;
  moveCache?: MoveCache;
  publish?: MoveEventPublisher;
  cacheDir?: string;
  maxDiskCacheBytes?: number;
  progressNotificationDelayMs?: number;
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
  repo: string;
  options: DetectMovesScopeOptions;
  timer?: NodeJS.Timeout;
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

  private nextTaskId = 1;
  private pendingInteractiveTasks = new Map<number, PendingInteractiveTask>();
  private activeBackgroundTask: ActiveBackgroundTask | null = null;

  private inFlight = new Map<string, Promise<MovesResponse>>();
  private cache = new Map<string, MovesResponse>();
  private scopeSequences = new Map<string, number>();

  private isTerminated = false;
  private activePhaseB: { cacheKey: string } | null = null;

  private progressNotifyTimer?: NodeJS.Timeout;
  private pendingProgressEvent?: {
    event: MoveIndexUpdatedEvent;
    publish?: MoveEventPublisher;
  };

  constructor(options?: MoveServiceOptions) {
    this.workerUrl = options?.workerUrl ?? new URL("./moveWorker.ts", import.meta.url);
    this.defaultTimeoutMs = options?.timeoutMs ?? 15_000;
    this.maxCacheEntries = options?.maxCacheEntries ?? 100;
    this.publisher = options?.publish;
    this.progressNotificationDelayMs = options?.progressNotificationDelayMs ?? 50;
    this.moveCache =
      options?.moveCache ??
      new MoveCache({
        maxBytes: options?.maxDiskCacheBytes,
      });
  }

  get isWorkerSpawned(): boolean {
    return this.interactiveWorker !== null || this.backgroundWorker !== null;
  }

  get isInteractiveWorkerSpawned(): boolean {
    return this.interactiveWorker !== null;
  }

  get isBackgroundWorkerSpawned(): boolean {
    return this.backgroundWorker !== null;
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
  ): string {
    const optionsKey = options ? JSON.stringify(options, Object.keys(options).toSorted()) : "";
    return `${repoDir}::${baseRev}::${headRev}::${DETECTOR_VERSION}::${optionsKey}`;
  }

  private resolveRepoName(
    repoDir: string,
    explicitRepo?: string,
    prRef?: { owner: string; repo: string; number: number },
  ): string {
    if (explicitRepo) return explicitRepo;
    if (prRef && prRef.owner && prRef.repo) return `${prRef.owner}/${prRef.repo}`;
    const remote = git.remoteRepoOf(repoDir);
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
        this.activeBackgroundTask.reject(new Error("Background worker terminated on scope change"));
        this.activeBackgroundTask = null;
      }
      this.updateBackgroundWorkerRef();
      void workerToKill.terminate();
    }
    this.activePhaseB = null;
  }

  private dispatchBackgroundTask(
    options: DetectMovesScopeOptions,
    detectOptions: MoveDetectionOptions & { maxFiles?: number; cpuBurnMs?: number },
    timeoutMs: number,
    cacheKey: string,
    repo: string,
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
      let timer: NodeJS.Timeout | undefined;

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.terminateBackgroundWorker();
          reject(new Error(`Background move detection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      this.activeBackgroundTask = {
        id,
        worker,
        cacheKey,
        repo,
        options,
        timer,
        resolve,
        reject,
      };

      this.updateBackgroundWorkerRef();

      try {
        const msg: MoveWorkerDetectRequest = {
          id,
          type: "detect",
          repoDir: options.repoDir,
          baseRev: options.baseRev,
          headRev: options.headRev,
          options: detectOptions,
        };
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
        worker.postMessage(msg);
      } catch (err) {
        this.activeBackgroundTask = null;
        if (timer) clearTimeout(timer);
        this.updateBackgroundWorkerRef();
        reject(err instanceof Error ? err : new Error(String(err)));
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
    const existing = this.cache.get(cacheKey);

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
      this.moveCache.write(repo, options.baseRev, options.headRev, DETECTOR_VERSION, {
        ...partialResponse,
        seq,
      });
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

    const event: MoveIndexUpdatedEvent = {
      owner: prRef.owner,
      repo: prRef.repo,
      number: prRef.number,
      scope: options.scopeParam ?? "head",
      base: options.baseRev,
      head: options.headRev,
    };

    this.pendingProgressEvent = {
      event,
      publish: options.publish ?? this.publisher,
    };

    if (this.progressNotificationDelayMs === 0) {
      const { event: ev, publish } = this.pendingProgressEvent;
      this.pendingProgressEvent = undefined;
      this.emitEvent(ev, publish);
      return;
    }

    if (!this.progressNotifyTimer) {
      this.progressNotifyTimer = setTimeout(() => {
        this.progressNotifyTimer = undefined;
        if (this.pendingProgressEvent && !this.isTerminated) {
          const { event: ev, publish } = this.pendingProgressEvent;
          this.pendingProgressEvent = undefined;
          this.emitEvent(ev, publish);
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

  private emitEvent(event: MoveIndexUpdatedEvent, customPublisher?: MoveEventPublisher): void {
    const publisher = customPublisher ?? this.publisher;
    if (publisher) {
      try {
        void publisher(event);
      } catch {
        // Event emission is best-effort
      }
    } else {
      try {
        publishMoveIndexUpdated(event);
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
    const existing = this.cache.get(key);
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
    this.cache.set(key, res);
    while (this.cache.size > this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
      else break;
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
    repo: string,
    cacheKey: string,
  ): void {
    if (this.isTerminated) return;

    // If cache already has the final complete result, nothing to do
    const cached = this.cache.get(cacheKey);
    if (cached?.complete) return;

    const isCustom = this.hasCustomOptions(options.options);

    // Check if on-disk cache already has complete result (only for canonical options)
    if (!isCustom) {
      const disk = this.moveCache.read(repo, options.baseRev, options.headRev, DETECTOR_VERSION);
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
    repo: string,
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
        this.moveCache.write(repo, options.baseRev, options.headRev, DETECTOR_VERSION, {
          ...finalResponse,
          seq,
        });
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
        const event: MoveIndexUpdatedEvent = {
          owner: prRef.owner,
          repo: prRef.repo,
          number: prRef.number,
          scope: options.scopeParam ?? "head",
          base: options.baseRev,
          head: options.headRev,
        };

        this.emitEvent(event, options.publish);
      }
    } catch {
      // Phase B failures in background do not crash the session or reject Phase A
    } finally {
      if (this.activePhaseB?.cacheKey === cacheKey) {
        this.activePhaseB = null;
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

    const repo = this.resolveRepoName(options.repoDir, options.repo, options.prRef);
    const key = this.getCacheKey(
      options.repoDir,
      options.baseRev,
      options.headRev,
      options.options,
    );

    // 1. Check in-memory bounded cache
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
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

    // 4. Run Phase A on dedicated interactive worker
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
          this.moveCache.write(repo, options.baseRev, options.headRev, DETECTOR_VERSION, {
            ...phaseAResponse,
            seq,
          });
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
      ...(options.prRef ? { prRef: options.prRef } : {}),
      ...(options.notify !== undefined ? { notify: options.notify } : {}),
    });

    const move = movesResult.moves.find((m) => m.id === options.id);
    if (!move) {
      throw new MoveNotFoundError(options.id);
    }

    // Callers cannot provide arbitrary paths:
    // Only indexed paths and 1-based inclusive line numbers are fetched asynchronously
    const [sourceLines, targetLines] = await Promise.all([
      this.getFileSliceAsync(
        options.repoDir,
        options.baseRev,
        move.source.path,
        move.source.startLine,
        move.source.endLine,
      ),
      this.getFileSliceAsync(
        options.repoDir,
        options.headRev,
        move.target.path,
        move.target.startLine,
        move.target.endLine,
      ),
    ]);

    return {
      base: options.baseRev,
      head: options.headRev,
      move,
      sourceLines,
      targetLines,
    };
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

    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "show", "--no-textconv", `${rev}:${path}`],
      {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5000,
        env: git.gitEnv(),
        encoding: "utf8",
      },
    );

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
      return;
    }
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(`${repoDir}::`)) {
        this.cache.delete(key);
      }
    }
  }

  async terminate(): Promise<void> {
    this.isTerminated = true;
    this.cancelProgressNotification();
    this.terminateBackgroundWorker();
    this.cache.clear();
    this.inFlight.clear();
    this.scopeSequences.clear();

    const toTerminate: Promise<number>[] = [];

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

export const defaultMoveService = new MoveService();
