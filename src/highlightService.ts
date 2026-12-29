// Per-blob syntax highlighting for the diff: whole files, off the event loop,
// computed once per (blob, language, highlighter version) and kept in memory
// and on disk. A blob's content never changes, so neither does its output.
// Both caches are bounded: memory by entries and bytes, disk by bytes (written
// atomically and swept least-recently-used first, see src/diskCache.ts).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import {
  MAX_HIGHLIGHT_SNIPPET_CHARS,
  type CodeBlock,
  type HighlightSnippetResult,
  type LineRun,
} from "@purr/api-types";
import { languageForFence } from "@purr/highlight";

import { BlobStore } from "./blobStore.ts";
import { decodeBlocks } from "./blockCodec.ts";
import { BLOCKS_VERSION } from "./blocks/extract.ts";
import { hasBlocksForLanguage } from "./blocks/queries.ts";
import {
  defaultDiskCacheDeps,
  sweepCacheDir,
  touchEntry,
  writeFileAtomic,
  type DiskCacheDeps,
} from "./diskCache.ts";
import { FORMATTING_VERSION } from "./highlight/formatting.ts";
import {
  grammarForLanguage,
  HIGHLIGHTER_VERSION,
  MAX_HIGHLIGHT_CHARS,
  type GrammarId,
} from "./highlight/policy.ts";
import {
  OUTLINE_VERSION,
  attachOutlineBindings,
  type OutlineWithBindings,
  type ServerBlobOutline,
  type ServerOutlineSymbol,
} from "./symbols/extract.ts";
import { hasOutlineForLanguage } from "./symbols/queries.ts";
import type { ScopeResolveQuery, ScopeResolveResult } from "./symbols/scopes.ts";
import type { HighlightFlowEngineQuery, HighlightFlowEngineResult } from "./symbols/flow.ts";
import { cacheDir as defaultCacheDir } from "./sessions.ts";
import type {
  HighlightBlocksJob,
  HighlightFlowJob,
  HighlightFormattingJob,
  HighlightJob,
  HighlightLinesJob,
  HighlightResolveJob,
  HighlightResult,
  HighlightSnippetJob,
  HighlightWarmMessage,
  HighlightWorkerReply,
} from "./highlightWorker.ts";
import { createCache, createDisposerScope, type Cache, type DisposerScope } from "./cache.ts";

/** Entries kept in memory (blobs, not lines). */
const MEMORY_ENTRIES = 200;
/** Memory kept for highlighting, measured as its JSON's length. */
const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
/** The disk cache's cap (`cacheDir()/highlight/`). */
const DEFAULT_DISK_BYTES = 100 * 1024 * 1024;
/** Entries kept in outline memory LRU. */
const OUTLINE_MEMORY_ENTRIES = 200;
/** Memory kept for outlines, measured as its JSON's length. */
const DEFAULT_OUTLINE_MEMORY_BYTES = 16 * 1024 * 1024;
/** The outline disk cache's cap (`cacheDir()/outline/`). */
const DEFAULT_OUTLINE_DISK_BYTES = 50 * 1024 * 1024;
/** Entries kept in block memory LRU. */
const BLOCKS_MEMORY_ENTRIES = 200;
/** Memory kept for blocks, measured as their JSON's length. */
const DEFAULT_BLOCKS_MEMORY_BYTES = 8 * 1024 * 1024;
/** The block disk cache's cap (`cacheDir()/blocks/`). */
const DEFAULT_BLOCKS_DISK_BYTES = 25 * 1024 * 1024;
/** Files whose blocks jobs failed that are remembered. */
const BLOCKS_FAILED_ENTRIES = 200;
/** A first failure can be another file's doing: it may have left the worker broken. */
const BLOCKS_FAILURES_ALLOWED = 2;
/** Entries kept in formatting memory LRU. */
const FORMATTING_MEMORY_ENTRIES = 200;
/** Memory kept for formatting-only runs, measured as its JSON's length. */
const DEFAULT_FORMATTING_MEMORY_BYTES = 8 * 1024 * 1024;
/** The formatting disk cache's cap (`cacheDir()/formatting/`). */
const DEFAULT_FORMATTING_DISK_BYTES = 25 * 1024 * 1024;
/** At most one disk sweep per this long, run after a write. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** Settled snippet results kept in memory. */
const SNIPPET_CACHE_ENTRIES = 500;
/**
 * How long the pool must be idle before a worker due for recycling is
 * replaced. A file the reader opens right after a large one is then
 * highlighted by warm workers rather than freshly started ones.
 */
const RECYCLE_IDLE_MS = 250;
/**
 * Quiet time after foreground work before non-highlight background jobs
 * (outlines, formatting classification) start on a multi-worker pool, so a
 * file switch right after colour lands finds all workers warm and free.
 */
export const BACKGROUND_IDLE_MS = 150;
/**
 * Maximum number of job dispatches that may skip a waiting non-highlight
 * background job (`outline`, `formatting`) before it becomes due and takes the
 * next available worker slot ahead of foreground and background highlight work.
 */
export const MAX_BACKGROUND_SKIPS = 8;
/**
 * Files larger than this skip inline outline extraction during a highlight job
 * so the worker slot is freed as soon as highlight lines are posted; callers
 * that need the outline compute it in a background outline-only job.
 */
export const LAZY_OUTLINE_THRESHOLD_CHARS = 128 * 1024;
/** Maximum queued snippet text, in UTF-16 units, before new snippet jobs answer `busy`. */
export const MAX_SNIPPET_QUEUE_CHARS = 2 * 1024 * 1024;

export type HighlightPriority = "foreground" | "background";

/**
 * Thrown when a symbol outline cannot be computed due to a transient worker
 * failure, crash, load error, or service shutdown (as opposed to deterministic
 * `null` for unsupported languages, binary blobs, files over `MAX_HIGHLIGHT_CHARS`,
 * or parse failures). Callers that persist derived results (such as move
 * detection) must not cache a result computed while an outline rejected with
 * this error.
 */
export class OutlineUnavailableError extends Error {
  constructor(message = "Outline unavailable: highlight worker failed or stopped") {
    super(message);
    this.name = "OutlineUnavailableError";
  }
}

/** Blocks could not be worked out this time. Nothing is remembered: a later call tries again. */
export class BlocksUnavailableError extends Error {
  constructor(message = "Blocks unavailable: highlight worker failed or stopped") {
    super(message);
    this.name = "BlocksUnavailableError";
  }
}

type SettledSnippetResult = { status: "ok"; lines: string[] } | { status: "plain" };

interface SnippetWaiter {
  resolve: (result: HighlightSnippetResult) => void;
  cleanup: () => void;
}

interface QueuedSnippetJob {
  key: string;
  job: HighlightSnippetJob;
  dispatched: boolean;
  waiters: Set<SnippetWaiter>;
}

interface WorkerJobOutcome {
  lines: string[] | null;
  failed: boolean;
}

interface WorkerOutlineOutcome {
  outline: ServerOutlineSymbol[] | null;
  failed: boolean;
}

interface WorkerBlocksOutcome {
  blocks: CodeBlock[] | null;
  failed: boolean;
  /** The worker answered with an error, rather than crashing or being stopped. */
  errored?: boolean;
}

interface WorkerResolveOutcome {
  resolved: ScopeResolveResult | null;
  failed: boolean;
}

interface WorkerFlowOutcome {
  flowResult: HighlightFlowEngineResult | null;
  failed: boolean;
}

interface WorkerFormattingOutcome {
  formattingOnlyRuns: LineRun[] | null;
  failed: boolean;
}

interface QueuedBlobJob {
  job: HighlightJob;
  outlineKey?: string;
  skipCount: number;
  resolve?: (outcome: WorkerJobOutcome) => void;
  resolveOutline?: (outcome: WorkerOutlineOutcome) => void;
  resolveBlocks?: (outcome: WorkerBlocksOutcome) => void;
  resolveResolve?: (outcome: WorkerResolveOutcome) => void;
  resolveFlow?: (outcome: WorkerFlowOutcome) => void;
  resolveFormatting?: (outcome: WorkerFormattingOutcome) => void;
}

interface InFlightBlobJob {
  priority: HighlightPriority;
  promise: Promise<string[] | null>;
  loading?: boolean;
  queued?: QueuedBlobJob;
  loadedText?: string | null;
  outlineJoin?: Promise<ServerOutlineSymbol[] | null | undefined>;
}

interface InFlightOutlineJob {
  priority: HighlightPriority;
  promise: Promise<ServerOutlineSymbol[] | null>;
  loading?: boolean;
  queued?: QueuedBlobJob;
  loadedText?: string | null;
  parentBlobJob?: InFlightBlobJob;
  fromHighlight?: boolean;
}

type FormattingVerdicts = Record<string, boolean>;

interface FormattingJobResult {
  verdicts: FormattingVerdicts | null;
  stored: boolean;
}

interface InFlightFormattingJob {
  priority: HighlightPriority;
  promise: Promise<FormattingJobResult>;
  loading?: boolean;
  queued?: QueuedBlobJob;
}

interface InFlightBlocksJob {
  priority: HighlightPriority;
  promise: Promise<CodeBlock[] | null>;
  loading?: boolean;
  queued?: QueuedBlobJob;
}

interface OutlineState {
  store: BlobStore<OutlineWithBindings>;
  inFlight: Map<string, InFlightOutlineJob>;
  waiting: Map<number, (outcome: WorkerOutlineOutcome) => void>;
}

interface BlocksState {
  store: BlobStore<CodeBlock[]>;
  /** Error replies by key, so a file that traps the parser stops costing a worker. */
  failures: Map<string, number>;
  inFlight: Map<string, InFlightBlocksJob>;
  waiting: Map<number, (outcome: WorkerBlocksOutcome) => void>;
}

const decodeOutline = (parsed: unknown): OutlineWithBindings | null | undefined => {
  if (parsed === null || Array.isArray(parsed)) return parsed;
  if (typeof parsed === "object" && "symbols" in parsed && Array.isArray(parsed.symbols)) {
    const imports =
      "imports" in parsed && Array.isArray(parsed.imports) ? parsed.imports : undefined;
    const exports =
      "exports" in parsed && Array.isArray(parsed.exports) ? parsed.exports : undefined;
    return attachOutlineBindings(parsed.symbols, imports, exports);
  }
  return undefined;
};

/** Imports and exports are properties on the array, which JSON would drop. */
const encodeOutline = (outline: OutlineWithBindings | null): unknown =>
  outline !== null && (outline.imports !== undefined || outline.exports !== undefined)
    ? {
        symbols: Array.from(outline),
        ...(outline.imports !== undefined ? { imports: outline.imports } : {}),
        ...(outline.exports !== undefined ? { exports: outline.exports } : {}),
      }
    : outline;

interface FormattingState {
  memory: Map<string, { verdicts: FormattingVerdicts | null; bytes: number }>;
  memoryBytes: number;
  lastSweep: number;
  inFlight: Map<string, InFlightFormattingJob>;
  waiting: Map<number, (outcome: WorkerFormattingOutcome) => void>;
}

function initFormattingState(): FormattingState {
  return {
    memory: new Map(),
    memoryBytes: 0,
    lastSweep: Number.NEGATIVE_INFINITY,
    inFlight: new Map(),
    waiting: new Map(),
  };
}

export const outlineCacheKey = (blob: string, language: string): string =>
  `${blob}-${language}-${HIGHLIGHTER_VERSION}-${OUTLINE_VERSION}`;

export const blocksCacheKey = (blob: string, language: string): string =>
  `${blob}-${language}-${HIGHLIGHTER_VERSION}-${BLOCKS_VERSION}`;

export const formattingCacheKey = (oldBlob: string, newBlob: string, language: string): string =>
  `${oldBlob}-${newBlob}-${language}-${HIGHLIGHTER_VERSION}-${FORMATTING_VERSION}`;

const runKeyOf = (r: LineRun): string => `${r.oldStart}:${r.oldEnd}:${r.newStart}:${r.newEnd}`;

const isFormattingVerdicts = (val: unknown): val is FormattingVerdicts =>
  typeof val === "object" &&
  val !== null &&
  !Array.isArray(val) &&
  Object.values(val).every((v) => typeof v === "boolean");

const missingRunsOf = (
  runs: readonly LineRun[],
  verdicts: FormattingVerdicts | undefined,
): LineRun[] =>
  verdicts === undefined ? [...runs] : runs.filter((r) => !Object.hasOwn(verdicts, runKeyOf(r)));

const filterRunsByVerdicts = (
  runs: readonly LineRun[],
  verdicts: FormattingVerdicts | null | undefined,
): LineRun[] => {
  if (!verdicts) return [];
  return runs.filter((r) => verdicts[runKeyOf(r)] === true);
};
const toBlobOutline = (
  blob: string,
  language: string,
  symbols: OutlineWithBindings | null,
): ServerBlobOutline | null =>
  symbols === null
    ? null
    : {
        blob,
        language,
        symbols: Array.from(symbols),
        ...(symbols.imports !== undefined ? { imports: symbols.imports } : {}),
        ...(symbols.exports !== undefined ? { exports: symbols.exports } : {}),
      };

const snippetKey = (language: string, text: string): string =>
  createHash("sha256")
    .update(language)
    .update("\0")
    .update(text)
    .update("\0")
    .update(HIGHLIGHTER_VERSION)
    .digest("hex");

export interface HighlightTimerHandle {
  cancel?: () => void;
  unref?: () => unknown;
}

const defaultHighlightSetTimeout = (callback: () => void, ms: number): HighlightTimerHandle => {
  const timer = setTimeout(callback, ms);
  return {
    cancel: () => clearTimeout(timer),
    unref: () => timer.unref(),
  };
};

const defaultHighlightClearTimeout = (handle: HighlightTimerHandle | undefined): void => {
  handle?.cancel?.();
};

export interface HighlightWorkerInstance {
  ref(): unknown;
  unref(): unknown;
  terminate(): Promise<unknown>;
  postMessage(value: unknown): void;
  on(event: "message", listener: (value: HighlightWorkerReply) => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
}

interface Slot {
  worker: HighlightWorkerInstance;
  generation: number;
  busy: boolean;
  foreground?: boolean;
  background?: boolean;
  /** Highlighted a file over the retire threshold; replaced once the pool is idle (§4.5). */
  retireDue: boolean;
  pendingRetire?: boolean;
  retiring: boolean;
  /** A replacement loading its predecessor's grammars: not free until it reports `warmed`. */
  warming: boolean;
  recycling?: Promise<void>;
  jobId?: number;
  loadedGrammars: GrammarId[];
}

export class HighlightService {
  private readonly dir: string;
  private readonly formattingDir: string;
  private readonly workerUrl: URL;
  private readonly createWorker: (url: URL) => HighlightWorkerInstance;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: byte-budgeted LRU syntax highlighting memory
  private readonly memory = new Map<string, { lines: string[] | null; bytes: number }>();
  private memoryBytes = 0;
  private readonly maxMemoryBytes: number;
  private readonly maxDiskBytes: number;
  private readonly maxFormattingMemoryBytes: number;
  private readonly maxFormattingDiskBytes: number;
  private readonly outlineState: OutlineState;
  private readonly blocksState: BlocksState;
  private readonly formattingState: FormattingState;
  private readonly sweepIntervalMs: number;
  private readonly diskDeps: DiskCacheDeps;
  private lastSweep = Number.NEGATIVE_INFINITY;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight syntax highlight jobs
  private readonly inFlight = new Map<string, InFlightBlobJob>();
  private readonly snippetCache: Cache<string, SettledSnippetResult>;
  private readonly ownScope: DisposerScope | undefined;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight snippet highlight jobs
  private readonly snippetInFlight = new Map<string, QueuedSnippetJob>();
  private readonly snippetQueue: QueuedSnippetJob[] = [];
  private snippetQueueChars = 0;
  private readonly maxSnippetQueueChars: number;
  private readonly slots: Slot[] = [];
  private readonly queue: QueuedBlobJob[] = [];
  private readonly backgroundQueue: QueuedBlobJob[] = [];
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: waiting syntax highlight requests
  private readonly waiting = new Map<number, (outcome: WorkerJobOutcome) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: waiting scope resolve requests
  private readonly resolveWaiting = new Map<number, (outcome: WorkerResolveOutcome) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: waiting flow analysis requests
  private readonly flowWaiting = new Map<number, (outcome: WorkerFlowOutcome) => void>();
  private nextId = 1;
  private stopping = false;
  private readonly poolSize: number;
  private readonly recycleIdleMs: number;
  private recycleTimer: HighlightTimerHandle | undefined;
  private readonly backgroundIdleMs: number;
  private readonly maxBackgroundSkips: number;
  private readonly setTimer: (callback: () => void, ms: number) => HighlightTimerHandle;
  private readonly clearTimer: (handle: HighlightTimerHandle | undefined) => void;
  private backgroundTimer: HighlightTimerHandle | undefined;
  private backgroundReady = false;

  constructor(
    options: {
      cacheDir?: string;
      poolSize?: number;
      workerUrl?: URL;
      /** Builds each pool worker; tests count them. */
      createWorker?: (url: URL) => HighlightWorkerInstance;
      maxMemoryBytes?: number;
      maxDiskBytes?: number;
      maxOutlineMemoryBytes?: number;
      maxOutlineDiskBytes?: number;
      maxBlocksMemoryBytes?: number;
      maxBlocksDiskBytes?: number;
      maxFormattingMemoryBytes?: number;
      maxFormattingDiskBytes?: number;
      sweepIntervalMs?: number;
      diskDeps?: DiskCacheDeps;
      scope?: DisposerScope;
      maxSnippetQueueChars?: number;
      maxSnippetCacheEntries?: number;
      /** Idle time before a worker due for recycling is replaced. */
      recycleIdleMs?: number;
      /** Quiet time before non-highlight background jobs start on a multi-worker pool. */
      backgroundIdleMs?: number;
      /** Dispatches that may skip a waiting non-highlight background job before it is due. */
      maxBackgroundSkips?: number;
      /** Timer hooks for deterministic scheduling tests. */
      setTimeout?: (callback: () => void, ms: number) => HighlightTimerHandle;
      clearTimeout?: (handle: HighlightTimerHandle | undefined) => void;
    } = {},
  ) {
    const baseCacheDir = options.cacheDir ?? defaultCacheDir();
    this.dir = join(baseCacheDir, "highlight");
    this.formattingDir = join(baseCacheDir, "formatting");
    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MEMORY_BYTES;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_DISK_BYTES;
    this.maxFormattingMemoryBytes =
      options.maxFormattingMemoryBytes ?? DEFAULT_FORMATTING_MEMORY_BYTES;
    this.maxFormattingDiskBytes = options.maxFormattingDiskBytes ?? DEFAULT_FORMATTING_DISK_BYTES;
    this.formattingState = initFormattingState();
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.diskDeps = options.diskDeps ?? defaultDiskCacheDeps;
    const shared = { sweepIntervalMs: this.sweepIntervalMs, diskDeps: this.diskDeps };
    this.outlineState = {
      store: new BlobStore({
        ...shared,
        dir: join(baseCacheDir, "outline"),
        maxEntries: OUTLINE_MEMORY_ENTRIES,
        maxMemoryBytes: options.maxOutlineMemoryBytes ?? DEFAULT_OUTLINE_MEMORY_BYTES,
        maxDiskBytes: options.maxOutlineDiskBytes ?? DEFAULT_OUTLINE_DISK_BYTES,
        decode: decodeOutline,
        encode: encodeOutline,
      }),
      inFlight: new Map(),
      waiting: new Map(),
    };
    this.blocksState = {
      store: new BlobStore({
        ...shared,
        dir: join(baseCacheDir, "blocks"),
        maxEntries: BLOCKS_MEMORY_ENTRIES,
        maxMemoryBytes: options.maxBlocksMemoryBytes ?? DEFAULT_BLOCKS_MEMORY_BYTES,
        maxDiskBytes: options.maxBlocksDiskBytes ?? DEFAULT_BLOCKS_DISK_BYTES,
        decode: decodeBlocks,
      }),
      // oxlint-disable-next-line purr/no-adhoc-state -- controller: bounded count of failed jobs
      failures: new Map(),
      inFlight: new Map(),
      waiting: new Map(),
    };
    this.maxSnippetQueueChars = options.maxSnippetQueueChars ?? MAX_SNIPPET_QUEUE_CHARS;
    this.recycleIdleMs = options.recycleIdleMs ?? RECYCLE_IDLE_MS;
    this.poolSize = options.poolSize ?? Math.max(1, Math.min(2, availableParallelism() - 1));
    this.backgroundIdleMs =
      options.backgroundIdleMs ?? (this.poolSize > 1 ? BACKGROUND_IDLE_MS : 0);
    this.maxBackgroundSkips = options.maxBackgroundSkips ?? MAX_BACKGROUND_SKIPS;
    this.setTimer = options.setTimeout ?? defaultHighlightSetTimeout;
    this.clearTimer = options.clearTimeout ?? defaultHighlightClearTimeout;
    this.workerUrl = options.workerUrl ?? new URL("./highlightWorker.ts", import.meta.url);
    this.createWorker = options.createWorker ?? ((url) => new Worker(url));
    const scope = options.scope ?? createDisposerScope();
    this.ownScope = options.scope ? undefined : scope;
    this.snippetCache = createCache<string, SettledSnippetResult>(
      {
        name: "highlight-snippets",
        invalidation: {
          on: "never",
          why: "snippet highlighting is keyed by language, text, and highlighter version",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: options.maxSnippetCacheEntries ?? SNIPPET_CACHE_ENTRIES,
      },
      { scope },
      (k) => k,
    );
    if (options.scope) {
      options.scope.add(() => {
        this.memory.clear();
        this.outlineState.store.clear();
        this.blocksState.store.clear();
        this.formattingState.memory.clear();
        this.formattingState.memoryBytes = 0;
      });
    }
  }

  private makeJob(text: string, language: string, kind: "snippet"): HighlightSnippetJob;
  private makeJob(text: string, language: string, kind: "highlight"): HighlightLinesJob;
  private makeJob(text: string, language: string, kind: "outline"): HighlightJob;
  private makeJob(text: string, language: string, kind: "blocks"): HighlightBlocksJob;
  private makeJob(
    text: string,
    language: string,
    kind: "highlight" | "outline" | "blocks" | "snippet",
  ): HighlightJob {
    return { id: this.nextId++, kind, text, language };
  }

  private makeFormattingJob(
    oldText: string,
    newText: string,
    language: string,
    runs: readonly LineRun[],
  ): HighlightFormattingJob {
    return {
      id: this.nextId++,
      kind: "formatting",
      text: oldText,
      newText,
      language,
      runs: [...runs],
    };
  }

  /**
   * Boots the workers now rather than on the first highlight. The app calls
   * this at launch so the first diff does not wait for a worker to start; a
   * service nobody warms (most test servers) never pays for one.
   */
  warm(): void {
    if (this.stopping || this.slots.length > 0) return;
    for (let index = 0; index < this.poolSize; index++) {
      const worker = this.createWorker(this.workerUrl);
      const slot: Slot = {
        worker,
        generation: 1,
        busy: false,
        retireDue: false,
        retiring: false,
        warming: false,
        loadedGrammars: [],
      };
      this.wireWorker(slot, worker, slot.generation);
      this.slots.push(slot);
    }
  }

  private wireWorker(slot: Slot, worker: HighlightWorkerInstance, generation: number): void {
    worker.unref();

    const onCrash = () => {
      if (slot.generation !== generation) return;
      slot.generation += 1;

      if (slot.jobId !== undefined) {
        const resolve = this.waiting.get(slot.jobId);
        if (resolve) {
          this.waiting.delete(slot.jobId);
          resolve({ lines: null, failed: true });
        }
        const resolveOutline = this.outlineState.waiting.get(slot.jobId);
        if (resolveOutline) {
          this.outlineState.waiting.delete(slot.jobId);
          resolveOutline({ outline: null, failed: true });
        }
        const resolveBlocks = this.blocksState.waiting.get(slot.jobId);
        if (resolveBlocks) {
          this.blocksState.waiting.delete(slot.jobId);
          resolveBlocks({ blocks: null, failed: true });
        }
        const resolveWaiter = this.resolveWaiting.get(slot.jobId);
        if (resolveWaiter) {
          this.resolveWaiting.delete(slot.jobId);
          resolveWaiter({ resolved: null, failed: true });
        }
        const flowWaiter = this.flowWaiting.get(slot.jobId);
        if (flowWaiter) {
          this.flowWaiting.delete(slot.jobId);
          flowWaiter({ flowResult: null, failed: true });
        }
        const resolveFormatting = this.formattingState.waiting.get(slot.jobId);
        if (resolveFormatting) {
          this.formattingState.waiting.delete(slot.jobId);
          resolveFormatting({ formattingOnlyRuns: null, failed: true });
        }
        slot.jobId = undefined;
      }
      slot.busy = false;
      slot.foreground = false;
      slot.background = false;
      slot.retireDue = false;
      slot.pendingRetire = false;
      slot.retiring = false;
      slot.warming = false;

      if (!this.stopping) {
        const nextWorker = this.createWorker(this.workerUrl);
        slot.worker = nextWorker;
        this.wireWorker(slot, nextWorker, slot.generation);
        this.pump();
        this.scheduleRecycle();
      }
    };

    worker.on("message", (message: HighlightWorkerReply) => {
      if (slot.generation !== generation) return;
      if ("type" in message) {
        slot.warming = false;
        this.pump();
        this.scheduleRecycle();
        return;
      }
      const result: HighlightResult = message;
      if (result.loadedGrammars) {
        slot.loadedGrammars = result.loadedGrammars;
      }
      const failed = typeof result.error === "string";

      // First message of a two-part highlight+outline job: resolve highlight lines
      // immediately while keeping the slot busy until the outline message arrives (§1.3).
      if (result.outlinePending && !failed && this.waiting.has(result.id)) {
        slot.pendingRetire = Boolean(result.retire);
        const resolve = this.waiting.get(result.id);
        if (resolve) {
          this.waiting.delete(result.id);
          resolve({ lines: result.lines ?? null, failed: false });
        }
        return;
      }

      const resolveBlocks = this.blocksState.waiting.get(result.id);
      if (resolveBlocks) {
        this.blocksState.waiting.delete(result.id);
        slot.jobId = undefined;
        slot.pendingRetire = false;
        const blocksOutcome: WorkerBlocksOutcome = {
          blocks: failed ? null : (result.blocks ?? null),
          failed,
          errored: failed,
        };
        // A parser trap leaves the worker's WebAssembly runtime unusable, so after
        // any failure it is replaced before it is given another job.
        if (failed || (result.retire && slot.retireDue)) {
          this.retireSlot(slot, worker);
          resolveBlocks(blocksOutcome);
          return;
        }
        if (result.retire) slot.retireDue = true;
        slot.busy = false;
        slot.foreground = false;
        slot.background = false;
        worker.unref();
        resolveBlocks(blocksOutcome);
        this.pump();
        this.scheduleRecycle();
        return;
      }

      if ("formattingOnlyRuns" in result) {
        slot.jobId = undefined;
        slot.pendingRetire = false;
        const formattingOutcome: WorkerFormattingOutcome = {
          formattingOnlyRuns: failed ? null : (result.formattingOnlyRuns ?? null),
          failed,
        };
        const resolveFormatting = this.formattingState.waiting.get(result.id);
        if (result.retire && slot.retireDue) {
          this.retireSlot(slot, worker);
          if (resolveFormatting) {
            this.formattingState.waiting.delete(result.id);
            resolveFormatting(formattingOutcome);
          }
          return;
        }
        if (result.retire) slot.retireDue = true;
        slot.busy = false;
        slot.foreground = false;
        slot.background = false;
        worker.unref();
        if (resolveFormatting) {
          this.formattingState.waiting.delete(result.id);
          resolveFormatting(formattingOutcome);
        }
        this.pump();
        this.scheduleRecycle();
        return;
      }

      // Second message of a two-part highlight+outline job, or single-message outline-only job.
      if ("outline" in result && !this.waiting.has(result.id)) {
        slot.jobId = undefined;
        const retire = Boolean(result.retire || slot.pendingRetire);
        slot.pendingRetire = false;
        const outlineOutcome: WorkerOutlineOutcome = {
          outline:
            failed || !result.outline
              ? null
              : attachOutlineBindings(result.outline, result.imports, result.exports),
          failed,
        };
        const resolveOutline = this.outlineState.waiting.get(result.id);
        if (retire && slot.retireDue) {
          this.retireSlot(slot, worker);
          if (resolveOutline) {
            this.outlineState.waiting.delete(result.id);
            resolveOutline(outlineOutcome);
          }
          return;
        }
        if (retire) slot.retireDue = true;
        slot.busy = false;
        slot.foreground = false;
        slot.background = false;
        worker.unref();
        if (resolveOutline) {
          this.outlineState.waiting.delete(result.id);
          resolveOutline(outlineOutcome);
        }
        this.pump();
        this.scheduleRecycle();
        return;
      }

      if ("resolved" in result) {
        slot.jobId = undefined;
        slot.pendingRetire = false;
        const resolveOutcome: WorkerResolveOutcome = {
          resolved: failed ? null : (result.resolved ?? null),
          failed,
        };
        const resolveWaiter = this.resolveWaiting.get(result.id);
        if (result.retire && slot.retireDue) {
          this.retireSlot(slot, worker);
          if (resolveWaiter) {
            this.resolveWaiting.delete(result.id);
            resolveWaiter(resolveOutcome);
          }
          return;
        }
        if (result.retire) slot.retireDue = true;
        slot.busy = false;
        slot.foreground = false;
        slot.background = false;
        worker.unref();
        if (resolveWaiter) {
          this.resolveWaiting.delete(result.id);
          resolveWaiter(resolveOutcome);
        }
        this.pump();
        this.scheduleRecycle();
        return;
      }

      if ("flowResult" in result) {
        slot.jobId = undefined;
        slot.pendingRetire = false;
        const flowOutcome: WorkerFlowOutcome = {
          flowResult: failed ? null : (result.flowResult ?? null),
          failed,
        };
        const flowWaiter = this.flowWaiting.get(result.id);
        if (result.retire && slot.retireDue) {
          this.retireSlot(slot, worker);
          if (flowWaiter) {
            this.flowWaiting.delete(result.id);
            flowWaiter(flowOutcome);
          }
          return;
        }
        if (result.retire) slot.retireDue = true;
        slot.busy = false;
        slot.foreground = false;
        slot.background = false;
        worker.unref();
        if (flowWaiter) {
          this.flowWaiting.delete(result.id);
          flowWaiter(flowOutcome);
        }
        this.pump();
        this.scheduleRecycle();
        return;
      }

      slot.jobId = undefined;
      slot.pendingRetire = false;
      const outcome: WorkerJobOutcome = {
        lines: failed ? null : (result.lines ?? null),
        failed,
      };
      const staleOutlineResolve = this.outlineState.waiting.get(result.id);
      if (staleOutlineResolve) {
        this.outlineState.waiting.delete(result.id);
        staleOutlineResolve({ outline: null, failed: true });
      }
      const staleResolveWaiter = this.resolveWaiting.get(result.id);
      if (staleResolveWaiter) {
        this.resolveWaiting.delete(result.id);
        staleResolveWaiter({ resolved: null, failed: true });
      }
      const staleFlowWaiter = this.flowWaiting.get(result.id);
      if (staleFlowWaiter) {
        this.flowWaiting.delete(result.id);
        staleFlowWaiter({ flowResult: null, failed: true });
      }
      const staleFormattingResolve = this.formattingState.waiting.get(result.id);
      if (staleFormattingResolve) {
        this.formattingState.waiting.delete(result.id);
        staleFormattingResolve({ formattingOnlyRuns: null, failed: true });
      }

      // §4.5: a worker that has highlighted a file over the threshold is due
      // for replacement. It keeps serving work until the pool is idle; a due
      // worker that crosses the threshold again is replaced at once.
      if (result.retire && slot.retireDue) {
        const resolve = this.waiting.get(result.id);
        this.retireSlot(slot, worker);
        if (resolve) {
          this.waiting.delete(result.id);
          resolve(outcome);
        }
        return;
      }
      if (result.retire) slot.retireDue = true;

      slot.busy = false;
      slot.foreground = false;
      slot.background = false;
      worker.unref();
      const resolve = this.waiting.get(result.id);
      if (resolve) {
        this.waiting.delete(result.id);
        resolve(outcome);
      }
      this.pump();
      this.scheduleRecycle();
    });

    worker.on("error", onCrash);
    worker.on("exit", onCrash);
  }

  /**
   * Replaces `worker`: the slot is retiring (not free) until its successor
   * starts under a new generation, so late events from `worker` are ignored.
   */
  private retireSlot(slot: Slot, worker: HighlightWorkerInstance): void {
    const grammarsToWarm = slot.loadedGrammars;
    slot.loadedGrammars = [];
    slot.retireDue = false;
    slot.retiring = true;
    slot.busy = false;
    slot.foreground = false;
    slot.background = false;
    slot.generation += 1;
    const recycling = this.recycleSlot(slot, worker, grammarsToWarm).finally(() => {
      if (slot.recycling === recycling) {
        slot.recycling = undefined;
      }
    });
    slot.recycling = recycling;
  }

  private cancelRecycle(): void {
    if (this.recycleTimer !== undefined) {
      this.clearTimer(this.recycleTimer);
      this.recycleTimer = undefined;
    }
  }

  private cancelBackgroundTimer(): void {
    if (this.backgroundTimer !== undefined) {
      this.clearTimer(this.backgroundTimer);
      this.backgroundTimer = undefined;
    }
  }

  private get hasHighlightWork(): boolean {
    if (this.queue.length > 0) return true;
    if (this.backgroundQueue.some((q) => q.job.kind === "highlight")) return true;
    if (this.snippetQueue.length > 0) return true;
    if (this.slots.some((slot) => slot.busy && !slot.background)) return true;
    for (const job of this.inFlight.values()) {
      if (job.loading) return true;
    }
    for (const job of this.outlineState.inFlight.values()) {
      if (job.priority === "foreground" && job.loading) return true;
    }
    for (const job of this.blocksState.inFlight.values()) {
      if (job.priority === "foreground" && job.loading) return true;
    }
    for (const job of this.formattingState.inFlight.values()) {
      if (job.priority === "foreground" && job.loading) return true;
    }
    return false;
  }

  /** A highlight job of the reader's is queued, or still reading what it will queue. */
  private get foregroundHighlightWaiting(): boolean {
    if (this.queue.some((q) => q.job.kind === "highlight")) return true;
    for (const job of this.inFlight.values()) {
      if (job.priority === "foreground" && job.loading) return true;
    }
    return false;
  }

  /**
   * Whether a waiting non-highlight background job has been skipped often enough to go next.
   * Blocks never go ahead of the reader's highlighting, however long they have waited.
   */
  private isDue(q: QueuedBlobJob): boolean {
    if (q.job.kind === "blocks" && this.foregroundHighlightWaiting) return false;
    return q.skipCount >= this.maxBackgroundSkips;
  }

  /** True while any worker is running a job. */
  private get working(): boolean {
    return this.slots.some((slot) => slot.busy);
  }

  /**
   * (Re)starts the countdown after which one due worker is replaced. It runs
   * only while the whole pool is idle: dispatching a job cancels it, and the
   * job's completion starts it again.
   */
  private scheduleRecycle(): void {
    this.cancelRecycle();
    if (this.stopping || this.working || !this.slots.some((slot) => slot.retireDue)) return;
    this.recycleTimer = this.setTimer(() => {
      this.recycleTimer = undefined;
      this.recycleOneIdleSlot();
    }, this.recycleIdleMs);
    this.recycleTimer.unref?.();
  }

  /**
   * Replaces one due worker after the pool has been idle (no job running, so
   * none queued) for the countdown, and never two at once: the next waits
   * until the replacement has warmed up (so a pool of two keeps a warm
   * worker) and for another idle spell counted from that warm-up's end.
   */
  private recycleOneIdleSlot(): void {
    if (this.stopping || this.working) return;
    if (this.slots.some((slot) => slot.retiring || slot.warming)) return;
    const slot = this.slots.find((candidate) => candidate.retireDue);
    if (slot) this.retireSlot(slot, slot.worker);
  }

  private async recycleSlot(
    slot: Slot,
    oldWorker: HighlightWorkerInstance,
    grammarsToWarm: readonly GrammarId[],
  ): Promise<void> {
    await oldWorker.terminate().catch(() => undefined);
    if (this.stopping) {
      slot.retiring = false;
      return;
    }
    const nextWorker = this.createWorker(this.workerUrl);
    slot.worker = nextWorker;
    slot.retiring = false;
    this.wireWorker(slot, nextWorker, slot.generation);
    if (grammarsToWarm.length > 0) {
      slot.warming = true;
      const warmMessage: HighlightWarmMessage = {
        type: "warm",
        grammars: [...grammarsToWarm],
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
      nextWorker.postMessage(warmMessage);
    }
    this.pump();
    this.scheduleRecycle();
  }

  private promoteJob(queued: QueuedBlobJob | undefined): void {
    if (!queued) return;
    const idx = this.backgroundQueue.indexOf(queued);
    if (idx !== -1) {
      this.backgroundQueue.splice(idx, 1);
      // Its wait so far was a background job's: here it queues with those a reader waits for.
      queued.skipCount = 0;
      this.queue.push(queued);
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
      this.pump();
    }
  }

  /**
   * `blob`'s highlighting as `language`. `load` reads the blob's text (null
   * for a binary blob) and is called only when neither cache has it: a cache
   * hit costs no git and no read of the blob. Foreground requests jump ahead
   * of queued background jobs; if a background job for the same blob is
   * already in flight, it is promoted rather than queued twice.
   */
  highlight(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority: HighlightPriority = "foreground",
  ): Promise<string[] | null> {
    if (this.stopping) return Promise.resolve(null);
    const key = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const remembered = this.memory.get(key);
    if (remembered) {
      this.remember(key, remembered.lines, remembered.bytes);
      return Promise.resolve(remembered.lines);
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      if (priority === "foreground" && pending.priority === "background") {
        pending.priority = "foreground";
        this.promoteJob(pending.queued);
      }
      return pending.promise;
    }

    let resolveOutlineJoin: ((val: ServerOutlineSymbol[] | null | undefined) => void) | undefined;
    const outlineJoin = hasOutlineForLanguage(language)
      ? new Promise<ServerOutlineSymbol[] | null | undefined>((resolve) => {
          resolveOutlineJoin = resolve;
        })
      : undefined;

    const outKey = hasOutlineForLanguage(language) ? outlineCacheKey(blob, language) : null;
    const existingOutline = outKey ? this.outlineState.inFlight.get(outKey) : undefined;
    const effectivePriority: HighlightPriority =
      priority === "foreground" || existingOutline?.priority === "foreground"
        ? "foreground"
        : "background";

    const entry: InFlightBlobJob = {
      priority: effectivePriority,
      promise: Promise.resolve(null),
      loading: true,
      outlineJoin,
    };
    if (existingOutline) {
      existingOutline.parentBlobJob = entry;
    }

    const job = this.fromDisk(key).then(
      async (cached) => {
        if (cached !== undefined) {
          entry.loading = false;
          resolveOutlineJoin?.(undefined);
          return cached;
        }
        const text =
          existingOutline?.loadedText !== undefined
            ? existingOutline.loadedText
            : await load().catch(() => null);
        entry.loadedText = text;
        entry.loading = false;
        if (text === null) {
          resolveOutlineJoin?.(null);
          return this.store(key, null);
        }
        const outcome = await this.compute(blob, language, text, entry, resolveOutlineJoin);
        if (outcome.failed) return null;
        return this.store(key, outcome.lines);
      },
      (err: unknown) => {
        entry.loading = false;
        resolveOutlineJoin?.(undefined);
        throw err;
      },
    );
    entry.promise = job;
    this.inFlight.set(key, entry);
    // The quiet window is reset when a highlight job actually needs a worker
    // (compute), not here: a disk-cache hit never dispatches, and resetting on
    // every probe would starve waiting outline/formatting jobs.
    // The caller handles the job's own rejection; this derived promise must not
    // become an unhandled rejection that takes the server down.
    void job
      .finally(() => {
        this.inFlight.delete(key);
        this.pump();
      })
      .catch(() => undefined);
    return job;
  }

  /** Whether `outline` would answer from memory, without reading the blob. */
  holdsOutline(blob: string, language: string): boolean {
    return this.outlineState.store.has(outlineCacheKey(blob, language));
  }

  /**
   * `blob`'s symbol outline as `language` (§1.3). Joins an in-flight highlight
   * job for the same blob when one is running; otherwise reads from the outline
   * memory/disk cache (`cacheDir()/outline/`) or dispatches an outline-only
   * worker job.
   *
   * Returns `null` deterministically when `language` has no outline query, the
   * blob is binary (`load()` resolves to `null`), exceeds `MAX_HIGHLIGHT_CHARS`,
   * or fails to parse. Rejects with `OutlineUnavailableError` on transient
   * failures (worker crash/error, `load()` rejection, or service shutdown).
   */
  outline(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority: HighlightPriority = "foreground",
  ): Promise<ServerBlobOutline | null> {
    if (this.stopping) {
      return Promise.reject(new OutlineUnavailableError("Outline service is stopping"));
    }
    if (!hasOutlineForLanguage(language)) return Promise.resolve(null);
    const key = outlineCacheKey(blob, language);
    const remembered = this.outlineState.store.recall(key);
    if (remembered !== undefined) {
      return Promise.resolve(toBlobOutline(blob, language, remembered.value));
    }
    const pendingOutline = this.outlineState.inFlight.get(key);
    if (pendingOutline) {
      if (priority === "foreground" && pendingOutline.priority === "background") {
        pendingOutline.priority = "foreground";
        this.promoteJob(pendingOutline.queued);
        if (
          pendingOutline.parentBlobJob &&
          pendingOutline.parentBlobJob.priority === "background"
        ) {
          pendingOutline.parentBlobJob.priority = "foreground";
          this.promoteJob(pendingOutline.parentBlobJob.queued);
        }
      }
      if (pendingOutline.fromHighlight) {
        return pendingOutline.promise.then(
          (symbols) => toBlobOutline(blob, language, symbols),
          () => {
            if (this.outlineState.inFlight.get(key) === pendingOutline) {
              this.outlineState.inFlight.delete(key);
            }
            if (this.stopping) {
              throw new OutlineUnavailableError("Outline service is stopping");
            }
            return this.outline(blob, language, load, priority);
          },
        );
      }
      return pendingOutline.promise.then((symbols) => toBlobOutline(blob, language, symbols));
    }

    const hlKey = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const hlPending = this.inFlight.get(hlKey);
    if (hlPending?.outlineJoin) {
      if (priority === "foreground" && hlPending.priority === "background") {
        hlPending.priority = "foreground";
        this.promoteJob(hlPending.queued);
      }
    }

    const entry: InFlightOutlineJob = {
      priority,
      promise: Promise.resolve(null),
      loading: true,
      parentBlobJob: hlPending,
    };

    const job = (async (): Promise<ServerOutlineSymbol[] | null> => {
      try {
        if (hlPending?.outlineJoin) {
          const joined = await hlPending.outlineJoin;
          if (joined !== undefined) return joined;
        }
        const afterWait = this.outlineState.store.recall(key);
        if (afterWait !== undefined) return afterWait.value;
        const cached = await this.outlineState.store.read(key);
        if (cached !== undefined) return cached;

        const hlNow = this.inFlight.get(hlKey);
        if (hlNow?.outlineJoin) {
          entry.parentBlobJob = hlNow;
          if (entry.priority === "foreground" && hlNow.priority === "background") {
            hlNow.priority = "foreground";
            this.promoteJob(hlNow.queued);
          }
          const joined = await hlNow.outlineJoin;
          if (joined !== undefined) return joined;
        }

        let text: string | null;
        const reusedText = entry.parentBlobJob?.loadedText ?? hlPending?.loadedText;
        if (reusedText !== undefined) {
          text = reusedText;
        } else {
          try {
            text = await load();
          } catch (err) {
            throw new OutlineUnavailableError(
              err instanceof Error ? err.message : "Failed to load blob for outline",
            );
          }
        }
        entry.loadedText = text;

        const hlAfterLoad = this.inFlight.get(hlKey);
        if (hlAfterLoad?.outlineJoin) {
          entry.parentBlobJob = hlAfterLoad;
          if (entry.priority === "foreground" && hlAfterLoad.priority === "background") {
            hlAfterLoad.priority = "foreground";
            this.promoteJob(hlAfterLoad.queued);
          }
          const joined = await hlAfterLoad.outlineJoin;
          if (joined !== undefined) return joined;
        }

        if (text === null) {
          this.outlineState.store.remember(key, null, 4);
          return null;
        }
        if (text.length > MAX_HIGHLIGHT_CHARS) {
          return this.storeOutline(key, null);
        }
        entry.loading = false;
        const outcome = await this.computeOutline(key, text, language, entry);
        if (outcome.failed) {
          throw new OutlineUnavailableError("Outline worker job failed");
        }
        return this.storeOutline(key, outcome.outline);
      } finally {
        entry.loading = false;
      }
    })();

    entry.promise = job;
    this.outlineState.inFlight.set(key, entry);
    if (priority === "foreground") {
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
    }
    void job
      .finally(() => {
        this.outlineState.inFlight.delete(key);
        this.pump();
      })
      .catch(() => undefined);
    return job.then((symbols) => toBlobOutline(blob, language, symbols));
  }

  /**
   * `blob`'s blocks as `language`, from memory, disk (`cacheDir()/blocks/`) or a worker job of
   * their own: they never wait for a highlight job, and no other job computes them.
   *
   * `null` when the language has no block query, the blob is binary (`load()` resolves to
   * `null`), over `MAX_HIGHLIGHT_CHARS`, or parses too badly. Rejects with
   * `BlocksUnavailableError` when the worker or `load()` fails, or the service stops. A blob
   * whose job has twice answered with an error is `null` from then on, for this process only.
   */
  blocks(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority: HighlightPriority = "foreground",
  ): Promise<CodeBlock[] | null> {
    if (this.stopping) {
      return Promise.reject(new BlocksUnavailableError("Block service is stopping"));
    }
    if (!hasBlocksForLanguage(language)) return Promise.resolve(null);
    const { store, inFlight } = this.blocksState;
    const key = blocksCacheKey(blob, language);
    const remembered = store.recall(key);
    if (remembered !== undefined) return Promise.resolve(remembered.value);
    if ((this.blocksState.failures.get(key) ?? 0) >= BLOCKS_FAILURES_ALLOWED) {
      return Promise.resolve(null);
    }
    const pending = inFlight.get(key);
    if (pending) {
      if (priority === "foreground" && pending.priority === "background") {
        pending.priority = "foreground";
        this.promoteJob(pending.queued);
      }
      return pending.promise;
    }

    const entry: InFlightBlocksJob = {
      priority,
      promise: Promise.resolve(null),
      loading: true,
    };
    const job = (async (): Promise<CodeBlock[] | null> => {
      try {
        const cached = await store.read(key);
        if (cached !== undefined) return cached;
        let text: string | null;
        try {
          text = await load();
        } catch (err) {
          throw new BlocksUnavailableError(
            err instanceof Error ? err.message : "Failed to load blob for blocks",
          );
        }
        if (text === null) {
          store.remember(key, null, 4);
          return null;
        }
        if (text.length > MAX_HIGHLIGHT_CHARS) return store.store(key, null, !this.stopping);
        entry.loading = false;
        const outcome = await this.computeBlocks(text, language, entry);
        if (outcome.errored) this.countBlocksFailure(key);
        if (outcome.failed) throw new BlocksUnavailableError("Blocks worker job failed");
        this.blocksState.failures.delete(key);
        return store.store(key, outcome.blocks, !this.stopping);
      } finally {
        entry.loading = false;
      }
    })();

    entry.promise = job;
    inFlight.set(key, entry);
    if (priority === "foreground") {
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
    }
    void job
      .finally(() => {
        inFlight.delete(key);
        this.pump();
      })
      .catch(() => undefined);
    return job;
  }

  private countBlocksFailure(key: string): void {
    const { failures } = this.blocksState;
    const count = (failures.get(key) ?? 0) + 1;
    failures.delete(key);
    failures.set(key, count);
    if (failures.size > BLOCKS_FAILED_ENTRIES) failures.delete(failures.keys().next().value!);
  }

  /**
   * Resolves the binding and member chain at `(line, column)` in `blob` as
   * `language` (§3.1); null when it has nothing to say of the file. Always runs
   * at foreground priority. Throws `OutlineUnavailableError` when it could not
   * answer: the blob was not read, or the worker crashed or rejected the job.
   * A parse cannot be stopped, so one of a file over
   * `LAZY_OUTLINE_THRESHOLD_CHARS` first awaits `beforeLargeParse`, which may
   * reject to give it up.
   */
  async resolve(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
    beforeLargeParse?: () => Promise<void>,
  ): Promise<ScopeResolveResult | null> {
    if (this.stopping) throw new OutlineUnavailableError();
    const grammarId = grammarForLanguage(language);
    if (!grammarId || grammarId === "markdown_inline") return null;

    const hlKey = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const outKey = hasOutlineForLanguage(language) ? outlineCacheKey(blob, language) : null;
    const reusedText =
      this.inFlight.get(hlKey)?.loadedText ??
      (outKey ? this.outlineState.inFlight.get(outKey)?.loadedText : undefined);

    const text =
      reusedText !== undefined
        ? reusedText
        : await load().catch(() => {
            throw new OutlineUnavailableError("Resolver could not read the blob");
          });
    if (this.stopping) throw new OutlineUnavailableError();
    if (text === null || text.length > MAX_HIGHLIGHT_CHARS) return null;
    if (text.length > LAZY_OUTLINE_THRESHOLD_CHARS) await beforeLargeParse?.();

    const outcome = await new Promise<WorkerResolveOutcome>((resolveWaiter) => {
      if (this.stopping) {
        resolveWaiter({ resolved: null, failed: true });
        return;
      }
      const job: HighlightResolveJob = {
        id: this.nextId++,
        kind: "resolve",
        text,
        language,
        line,
        column,
        ...(query ? { query } : {}),
      };
      const queued: QueuedBlobJob = {
        job,
        skipCount: 0,
        resolveResolve: (res) => {
          resolveWaiter(res);
        },
      };
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
      this.queue.push(queued);
      this.pump();
    });

    if (outcome.failed) throw new OutlineUnavailableError("Resolver worker job failed");
    return outcome.resolved;
  }

  /**
   * Runs intra-file value-flow slicing or verified AST call-site extraction on
   * `blob` as `language`. Runs at foreground priority and throws
   * `OutlineUnavailableError` when the worker crashes or rejects the job.
   */
  async flow(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    query: HighlightFlowEngineQuery,
  ): Promise<HighlightFlowEngineResult | null> {
    if (this.stopping) throw new OutlineUnavailableError();
    const grammarId = grammarForLanguage(language);
    if (!grammarId || grammarId === "markdown_inline") return null;

    const hlKey = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const outKey = hasOutlineForLanguage(language) ? outlineCacheKey(blob, language) : null;
    const reusedText =
      this.inFlight.get(hlKey)?.loadedText ??
      (outKey ? this.outlineState.inFlight.get(outKey)?.loadedText : undefined);

    const text = reusedText !== undefined ? reusedText : await load().catch(() => null);
    if (text === null || text.length > MAX_HIGHLIGHT_CHARS || this.stopping) {
      if (this.stopping) throw new OutlineUnavailableError();
      return null;
    }

    const outcome = await new Promise<WorkerFlowOutcome>((resolveWaiter) => {
      if (this.stopping) {
        resolveWaiter({ flowResult: null, failed: true });
        return;
      }
      const job: HighlightFlowJob = {
        id: this.nextId++,
        kind: "flow",
        text,
        language,
        query,
      };
      const queued: QueuedBlobJob = {
        job,
        skipCount: 0,
        resolveFlow: (res) => {
          resolveWaiter(res);
        },
      };
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
      this.queue.push(queued);
      this.pump();
    });

    if (outcome.failed) throw new OutlineUnavailableError("Flow worker job failed");
    return outcome.flowResult;
  }

  /**
   * Classifies which change blocks in `runs` between `oldBlob` and `newBlob`
   * are formatting-only (`§6`). Cached in memory and on disk under
   * `cacheDir()/formatting/` keyed by
   * `(oldBlob, newBlob, language, HIGHLIGHTER_VERSION, FORMATTING_VERSION)` as
   * per-run verdicts (`runKey -> boolean`). Runs at background priority by
   * default so it never delays highlight output. When `onBackgroundComplete`
   * is provided and a worker job is needed, starts the background job,
   * answers `[]` immediately, and calls `onBackgroundComplete` when it lands.
   */
  formatting(
    oldBlob: string,
    newBlob: string,
    language: string,
    runs: readonly LineRun[],
    loadOld: () => Promise<string | null>,
    loadNew: () => Promise<string | null>,
    priority: HighlightPriority = "background",
    onBackgroundComplete?: (runs: LineRun[]) => void,
  ): Promise<LineRun[]> {
    if (this.stopping || runs.length === 0) {
      return Promise.resolve([]);
    }
    const key = formattingCacheKey(oldBlob, newBlob, language);
    const remembered = this.formattingState.memory.get(key);
    if (remembered !== undefined) {
      if (remembered.verdicts === null) {
        this.rememberFormatting(key, null, remembered.bytes);
        return Promise.resolve([]);
      }
      if (missingRunsOf(runs, remembered.verdicts).length === 0) {
        this.rememberFormatting(key, remembered.verdicts, remembered.bytes);
        return Promise.resolve(filterRunsByVerdicts(runs, remembered.verdicts));
      }
    }

    return (async (): Promise<LineRun[]> => {
      if (remembered === undefined) {
        const diskVerdicts = await this.fromFormattingDisk(key);
        if (diskVerdicts === null) {
          return [];
        }
        if (diskVerdicts !== undefined && missingRunsOf(runs, diskVerdicts).length === 0) {
          return filterRunsByVerdicts(runs, diskVerdicts);
        }
      }

      const jobPromise = this.runFormattingJob(key, language, runs, loadOld, loadNew, priority);

      if (onBackgroundComplete) {
        void jobPromise
          .then(({ verdicts, stored }) => {
            if (stored && !this.stopping) {
              onBackgroundComplete(filterRunsByVerdicts(runs, verdicts));
            }
          })
          .catch(() => undefined);
        return [];
      }

      return jobPromise.then(({ verdicts }) => filterRunsByVerdicts(runs, verdicts));
    })();
  }

  private runFormattingJob(
    key: string,
    language: string,
    runs: readonly LineRun[],
    loadOld: () => Promise<string | null>,
    loadNew: () => Promise<string | null>,
    priority: HighlightPriority,
  ): Promise<FormattingJobResult> {
    const pending = this.formattingState.inFlight.get(key);
    if (pending && priority === "foreground" && pending.priority === "background") {
      pending.priority = "foreground";
      this.promoteJob(pending.queued);
    }

    const entry: InFlightFormattingJob = {
      priority,
      promise: Promise.resolve({ verdicts: null, stored: false }),
      loading: true,
    };

    const job = (async (): Promise<FormattingJobResult> => {
      try {
        if (pending) {
          await pending.promise.catch(() => undefined);
        }
        const afterWait = this.formattingState.memory.get(key);
        if (afterWait?.verdicts === null) {
          this.rememberFormatting(key, null, afterWait.bytes);
          return { verdicts: null, stored: true };
        }
        const baseVerdicts = afterWait?.verdicts;
        const missing = missingRunsOf(runs, baseVerdicts);
        if (missing.length === 0 && baseVerdicts !== undefined) {
          this.rememberFormatting(key, baseVerdicts, afterWait!.bytes);
          return { verdicts: baseVerdicts, stored: true };
        }

        const [oldText, newText] = await Promise.all([
          loadOld().catch(() => null),
          loadNew().catch(() => null),
        ]);
        entry.loading = false;
        if (oldText === null || newText === null) {
          return { verdicts: baseVerdicts ?? null, stored: false };
        }
        if (oldText.length > MAX_HIGHLIGHT_CHARS || newText.length > MAX_HIGHLIGHT_CHARS) {
          return { verdicts: this.storeFormatting(key, null), stored: true };
        }
        const outcome = await this.computeFormatting(oldText, newText, language, missing, entry);
        if (outcome.failed) return { verdicts: baseVerdicts ?? null, stored: false };
        if (outcome.formattingOnlyRuns === null) {
          return { verdicts: this.storeFormatting(key, null), stored: true };
        }
        const latestBase = this.formattingState.memory.get(key)?.verdicts ?? baseVerdicts ?? {};
        const positive = new Set(outcome.formattingOnlyRuns.map(runKeyOf));
        const merged: FormattingVerdicts = { ...latestBase };
        for (const r of missing) {
          merged[runKeyOf(r)] = positive.has(runKeyOf(r));
        }
        return { verdicts: this.storeFormatting(key, merged), stored: true };
      } finally {
        entry.loading = false;
      }
    })();

    entry.promise = job;
    this.formattingState.inFlight.set(key, entry);
    if (priority === "foreground") {
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
    }
    void job
      .finally(() => {
        if (this.formattingState.inFlight.get(key) === entry) {
          this.formattingState.inFlight.delete(key);
        }
        this.pump();
      })
      .catch(() => undefined);
    return job;
  }

  /**
   * Highlights Markdown code fences in order. Snippet jobs queue behind blob
   * jobs; a snippet that would push the snippet queue past `maxSnippetQueueChars`
   * answers `busy` without queuing. Aborting `signal` removes any of this
   * request's still-queued snippet jobs.
   */
  highlightSnippets(
    snippets: readonly { language: string; text: string }[],
    signal?: AbortSignal,
  ): Promise<HighlightSnippetResult[]> {
    return Promise.all(
      snippets.map((snippet) => this.highlightSnippet(snippet.language, snippet.text, signal)),
    );
  }

  highlightSnippet(
    rawLanguage: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<HighlightSnippetResult> {
    if (this.stopping) return Promise.resolve({ status: "plain" });
    if (text.length > MAX_HIGHLIGHT_SNIPPET_CHARS) return Promise.resolve({ status: "plain" });
    const language = languageForFence(rawLanguage);
    if (!language) return Promise.resolve({ status: "plain" });
    const key = snippetKey(language, text);
    const cached = this.snippetCache.peek(key);
    if (cached !== undefined) return Promise.resolve(cached.value);
    if (signal?.aborted) return Promise.resolve({ status: "plain" });

    let entry = this.snippetInFlight.get(key);
    if (!entry) {
      if (this.snippetQueueChars + text.length > this.maxSnippetQueueChars) {
        return Promise.resolve({ status: "busy" });
      }
      entry = {
        key,
        job: this.makeJob(text, language, "snippet"),
        dispatched: false,
        waiters: new Set(),
      };
      this.snippetInFlight.set(key, entry);
      this.snippetQueue.push(entry);
      this.snippetQueueChars += text.length;
    }

    const shared = entry;
    return new Promise<HighlightSnippetResult>((resolve) => {
      const onAbort = () => {
        waiter.cleanup();
        shared.waiters.delete(waiter);
        if (shared.waiters.size === 0 && !shared.dispatched) {
          const idx = this.snippetQueue.indexOf(shared);
          if (idx !== -1) {
            this.snippetQueue.splice(idx, 1);
            this.snippetQueueChars -= shared.job.text.length;
          }
          this.snippetInFlight.delete(shared.key);
        }
        resolve({ status: "plain" });
      };
      const waiter: SnippetWaiter = {
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      shared.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!shared.dispatched) {
        this.pump();
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelRecycle();
    this.cancelBackgroundTimer();
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item?.resolve?.({ lines: null, failed: true });
      item?.resolveOutline?.({ outline: null, failed: true });
      item?.resolveBlocks?.({ blocks: null, failed: true });
      item?.resolveResolve?.({ resolved: null, failed: true });
      item?.resolveFlow?.({ flowResult: null, failed: true });
      item?.resolveFormatting?.({ formattingOnlyRuns: null, failed: true });
    }
    while (this.backgroundQueue.length > 0) {
      const item = this.backgroundQueue.shift();
      item?.resolve?.({ lines: null, failed: true });
      item?.resolveOutline?.({ outline: null, failed: true });
      item?.resolveBlocks?.({ blocks: null, failed: true });
      item?.resolveResolve?.({ resolved: null, failed: true });
      item?.resolveFlow?.({ flowResult: null, failed: true });
      item?.resolveFormatting?.({ formattingOnlyRuns: null, failed: true });
    }
    while (this.snippetQueue.length > 0) {
      const entry = this.snippetQueue.shift();
      if (!entry) continue;
      this.snippetQueueChars -= entry.job.text.length;
      this.snippetInFlight.delete(entry.key);
      for (const waiter of entry.waiters) {
        waiter.cleanup();
        waiter.resolve({ status: "plain" });
      }
      entry.waiters.clear();
    }
    for (const [id, resolve] of this.waiting) {
      this.waiting.delete(id);
      resolve({ lines: null, failed: true });
    }
    for (const [id, resolveOutline] of this.outlineState.waiting) {
      this.outlineState.waiting.delete(id);
      resolveOutline({ outline: null, failed: true });
    }
    for (const [id, resolveBlocks] of this.blocksState.waiting) {
      this.blocksState.waiting.delete(id);
      resolveBlocks({ blocks: null, failed: true });
    }
    for (const [id, resolveWaiter] of this.resolveWaiting) {
      this.resolveWaiting.delete(id);
      resolveWaiter({ resolved: null, failed: true });
    }
    for (const [id, flowWaiter] of this.flowWaiting) {
      this.flowWaiting.delete(id);
      flowWaiter({ flowResult: null, failed: true });
    }
    for (const [id, resolveFormatting] of this.formattingState.waiting) {
      this.formattingState.waiting.delete(id);
      resolveFormatting({ formattingOnlyRuns: null, failed: true });
    }
    this.snippetQueueChars = 0;
    this.memory.clear();
    this.outlineState.store.clear();
    this.blocksState.store.clear();
    this.formattingState.memory.clear();
    this.formattingState.memoryBytes = 0;
    this.snippetCache.clear();
    this.ownScope?.dispose();
    await Promise.all(
      this.slots.map((slot) => {
        slot.generation += 1;
        return slot.recycling ?? slot.worker.terminate();
      }),
    );
  }

  private async fromDisk(key: string): Promise<string[] | null | undefined> {
    try {
      const file = join(this.dir, `${key}.json`);
      const raw = await readFile(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed === null ||
        (Array.isArray(parsed) && parsed.every((line) => typeof line === "string"))
      ) {
        touchEntry(file, this.diskDeps);
        this.remember(key, parsed, raw.length);
        return parsed;
      }
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
        return undefined;
      }
      /* unreadable or corrupt cache entry: recompute */
    }
    return undefined;
  }

  private async fromFormattingDisk(key: string): Promise<FormattingVerdicts | null | undefined> {
    try {
      const file = join(this.formattingDir, `${key}.json`);
      const raw = await readFile(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || isFormattingVerdicts(parsed)) {
        touchEntry(file, this.diskDeps);
        this.rememberFormatting(key, parsed, raw.length);
        return parsed;
      }
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
        return undefined;
      }
      /* unreadable or corrupt cache entry: recompute */
    }
    return undefined;
  }

  private store(key: string, lines: string[] | null): string[] | null {
    const json = JSON.stringify(lines);
    this.remember(key, lines, json.length);
    if (lines !== null) {
      try {
        writeFileAtomic(join(this.dir, `${key}.json`), json, this.diskDeps);
      } catch {
        /* an unwritable cache directory: the memory cache still serves this process */
      }
      this.sweepSoon();
    }
    return lines;
  }

  private storeOutline(
    key: string,
    outline: OutlineWithBindings | null,
  ): ServerOutlineSymbol[] | null {
    return this.outlineState.store.store(key, outline, !this.stopping);
  }

  private storeFormatting(
    key: string,
    verdicts: FormattingVerdicts | null,
  ): FormattingVerdicts | null {
    const json = JSON.stringify(verdicts);
    this.rememberFormatting(key, verdicts, json.length);
    if (!this.stopping) {
      try {
        writeFileAtomic(join(this.formattingDir, `${key}.json`), json, this.diskDeps);
      } catch {
        /* an unwritable cache directory: the memory cache still serves this process */
      }
      this.sweepFormattingSoon();
    }
    return verdicts;
  }

  /** Keeps the disk cache under its cap: after a write, at most once per interval. */
  private sweepSoon(): void {
    const now = Date.now();
    if (now - this.lastSweep < this.sweepIntervalMs) return;
    this.lastSweep = now;
    sweepCacheDir(this.dir, this.maxDiskBytes, this.diskDeps);
  }

  private sweepFormattingSoon(): void {
    const now = Date.now();
    if (now - this.formattingState.lastSweep < this.sweepIntervalMs) return;
    this.formattingState.lastSweep = now;
    sweepCacheDir(this.formattingDir, this.maxFormattingDiskBytes, this.diskDeps);
  }

  /** Stores result into memory cache front, evicting oldest if exceeding entry or byte cap. */
  private remember(key: string, lines: string[] | null, bytes: number): void {
    const previous = this.memory.get(key);
    if (previous) {
      this.memory.delete(key);
      this.memoryBytes -= previous.bytes;
    }
    this.memory.set(key, { lines, bytes });
    this.memoryBytes += bytes;

    while (
      this.memory.size > 1 &&
      (this.memory.size > MEMORY_ENTRIES || this.memoryBytes > this.maxMemoryBytes)
    ) {
      const oldest = this.memory.keys().next();
      if (oldest.done) break;
      this.memoryBytes -= this.memory.get(oldest.value)?.bytes ?? 0;
      this.memory.delete(oldest.value);
    }
  }

  private rememberFormatting(
    key: string,
    verdicts: FormattingVerdicts | null,
    bytes: number,
  ): void {
    const mem = this.formattingState.memory;
    const previous = mem.get(key);
    if (previous) {
      mem.delete(key);
      this.formattingState.memoryBytes -= previous.bytes;
    }
    mem.set(key, { verdicts, bytes });
    this.formattingState.memoryBytes += bytes;

    while (
      mem.size > 1 &&
      (mem.size > FORMATTING_MEMORY_ENTRIES ||
        this.formattingState.memoryBytes > this.maxFormattingMemoryBytes)
    ) {
      const oldest = mem.keys().next();
      if (oldest.done) break;
      this.formattingState.memoryBytes -= mem.get(oldest.value)?.bytes ?? 0;
      mem.delete(oldest.value);
    }
  }

  private compute(
    blob: string,
    language: string,
    text: string,
    entry: InFlightBlobJob,
    resolveOutlineJoin?: (val: ServerOutlineSymbol[] | null | undefined) => void,
  ): Promise<WorkerJobOutcome> {
    if (this.stopping) {
      resolveOutlineJoin?.(undefined);
      return Promise.resolve({ lines: null, failed: true });
    }
    const hasOutline = hasOutlineForLanguage(language);
    const fullOutKey = hasOutline ? outlineCacheKey(blob, language) : null;
    const cachedOutline =
      fullOutKey !== null ? this.outlineState.store.peek(fullOutKey) : undefined;
    const lazyOutline = text.length > LAZY_OUTLINE_THRESHOLD_CHARS;
    const outKey =
      fullOutKey !== null && cachedOutline === undefined && !lazyOutline ? fullOutKey : null;
    return new Promise((resolve) => {
      const job = this.makeJob(text, language, "highlight");
      if (outKey === null) {
        job.skipOutline = true;
      }
      let resolveOutlineWaiter: ((outcome: WorkerOutlineOutcome) => void) | undefined;
      let adoptedIdx = -1;
      let adoptedFromFg = false;
      let adoptedOutline: QueuedBlobJob | undefined;
      if (outKey !== null) {
        const existingOutline = this.outlineState.inFlight.get(outKey);
        adoptedOutline = existingOutline?.queued;
        if (existingOutline) {
          existingOutline.parentBlobJob = entry;
          if (existingOutline.priority === "foreground" && entry.priority === "background") {
            entry.priority = "foreground";
          }
        }
        if (adoptedOutline) {
          const fgIdx = this.queue.indexOf(adoptedOutline);
          if (fgIdx !== -1) {
            this.queue.splice(fgIdx, 1);
            adoptedIdx = fgIdx;
            adoptedFromFg = true;
          } else {
            const bgIdx = this.backgroundQueue.indexOf(adoptedOutline);
            if (bgIdx !== -1) {
              this.backgroundQueue.splice(bgIdx, 1);
              adoptedIdx = bgIdx;
            }
          }
        }
        const wasAdopted = adoptedIdx !== -1 && adoptedOutline !== undefined;
        const outlinePromise = new Promise<ServerOutlineSymbol[] | null>(
          (resOutline, rejOutline) => {
            resolveOutlineWaiter = (outcome) => {
              if (outcome.failed) {
                if (wasAdopted && adoptedOutline) {
                  if (this.stopping) {
                    adoptedOutline.resolveOutline?.({ outline: null, failed: true });
                  } else if (adoptedFromFg || existingOutline?.priority === "foreground") {
                    this.queue.push(adoptedOutline);
                    this.pump();
                  } else {
                    this.backgroundQueue.push(adoptedOutline);
                    this.pump();
                  }
                }
                resolveOutlineJoin?.(undefined);
                rejOutline(new OutlineUnavailableError("Outline worker job failed"));
                return;
              }
              const stored = this.storeOutline(outKey, outcome.outline);
              if (wasAdopted && adoptedOutline) {
                adoptedOutline.resolveOutline?.({ outline: stored, failed: false });
              }
              resolveOutlineJoin?.(stored);
              resOutline(stored);
            };
          },
        );
        void outlinePromise.catch(() => undefined);
        if (!existingOutline && !this.outlineState.store.has(outKey)) {
          const outlineEntry: InFlightOutlineJob = {
            priority: entry.priority,
            promise: outlinePromise,
            parentBlobJob: entry,
            fromHighlight: true,
          };
          this.outlineState.inFlight.set(outKey, outlineEntry);
          void outlinePromise
            .finally(() => {
              if (this.outlineState.inFlight.get(outKey) === outlineEntry) {
                this.outlineState.inFlight.delete(outKey);
              }
            })
            .catch(() => undefined);
        }
      } else if (!hasOutline) {
        resolveOutlineJoin?.(null);
      } else if (cachedOutline !== undefined) {
        resolveOutlineJoin?.(cachedOutline.value);
      } else {
        resolveOutlineJoin?.(undefined);
      }

      const queued: QueuedBlobJob = {
        job,
        outlineKey: outKey ?? undefined,
        skipCount: 0,
        resolve: (outcome) => {
          entry.queued = undefined;
          resolve(outcome);
        },
        resolveOutline: resolveOutlineWaiter,
      };
      entry.queued = queued;
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
      if (entry.priority === "foreground") {
        if (adoptedFromFg && adoptedIdx !== -1 && adoptedIdx <= this.queue.length) {
          this.queue.splice(adoptedIdx, 0, queued);
        } else {
          this.queue.push(queued);
        }
      } else {
        this.backgroundQueue.push(queued);
      }
      this.pump();
    });
  }

  private computeOutline(
    outKey: string,
    text: string,
    language: string,
    entry: InFlightOutlineJob,
  ): Promise<WorkerOutlineOutcome> {
    if (this.stopping) return Promise.resolve({ outline: null, failed: true });
    return new Promise((resolve) => {
      const queued: QueuedBlobJob = {
        job: this.makeJob(text, language, "outline"),
        outlineKey: outKey,
        skipCount: 0,
        resolveOutline: (outcome) => {
          entry.queued = undefined;
          resolve(outcome);
        },
      };
      entry.queued = queued;
      if (entry.priority === "foreground") {
        this.backgroundReady = false;
        this.cancelBackgroundTimer();
        this.queue.push(queued);
      } else {
        this.backgroundQueue.push(queued);
      }
      this.pump();
    });
  }

  private computeBlocks(
    text: string,
    language: string,
    entry: InFlightBlocksJob,
  ): Promise<WorkerBlocksOutcome> {
    if (this.stopping) return Promise.resolve({ blocks: null, failed: true });
    return new Promise((resolve) => {
      const queued: QueuedBlobJob = {
        job: this.makeJob(text, language, "blocks"),
        skipCount: 0,
        resolveBlocks: (outcome) => {
          entry.queued = undefined;
          resolve(outcome);
        },
      };
      entry.queued = queued;
      if (entry.priority === "foreground") {
        this.backgroundReady = false;
        this.cancelBackgroundTimer();
        this.queue.push(queued);
      } else {
        this.backgroundQueue.push(queued);
      }
      this.pump();
    });
  }

  private computeFormatting(
    oldText: string,
    newText: string,
    language: string,
    runs: readonly LineRun[],
    entry: InFlightFormattingJob,
  ): Promise<WorkerFormattingOutcome> {
    if (this.stopping) return Promise.resolve({ formattingOnlyRuns: null, failed: true });
    return new Promise((resolve) => {
      const queued: QueuedBlobJob = {
        job: this.makeFormattingJob(oldText, newText, language, runs),
        skipCount: 0,
        resolveFormatting: (outcome) => {
          entry.queued = undefined;
          resolve(outcome);
        },
      };
      entry.queued = queued;
      if (entry.priority === "foreground") {
        this.backgroundReady = false;
        this.cancelBackgroundTimer();
        this.queue.push(queued);
      } else {
        this.backgroundQueue.push(queued);
      }
      this.pump();
    });
  }

  private isAdoptingOutline(q: QueuedBlobJob): boolean {
    return (
      q.job.kind === "outline" &&
      q.outlineKey !== undefined &&
      Boolean(this.outlineState.inFlight.get(q.outlineKey)?.parentBlobJob?.loading)
    );
  }

  /**
   * The next foreground job. Others go ahead of outlines, since one lookup can
   * queue dozens and colour or a resolve should not wait for them all, but only
   * `maxBackgroundSkips` times: then the outline has its turn.
   */
  private nextForegroundIndex(): number {
    const due = this.queue.findIndex(
      (q) =>
        q.job.kind === "outline" &&
        q.skipCount >= this.maxBackgroundSkips &&
        !this.isAdoptingOutline(q),
    );
    if (due !== -1) return due;
    const urgent = this.queue.findIndex((q) => q.job.kind !== "outline");
    return urgent !== -1 ? urgent : this.queue.findIndex((q) => !this.isAdoptingOutline(q));
  }

  /** Counts a job that went ahead of the first foreground outline waiting. */
  private incrementWaitingOutlineSkips(dispatched: HighlightJob): void {
    if (dispatched.kind === "outline") return;
    const waiting = this.queue.find((q) => q.job.kind === "outline" && !this.isAdoptingOutline(q));
    if (waiting) waiting.skipCount += 1;
  }

  private incrementWaitingBackgroundSkips(): void {
    for (const waiting of this.backgroundQueue) {
      if (waiting.job.kind !== "highlight" && !this.isAdoptingOutline(waiting)) {
        waiting.skipCount += 1;
      }
    }
  }

  private pump(): void {
    if (this.stopping) return;
    this.warm();
    if (this.hasHighlightWork) {
      this.backgroundReady = false;
      this.cancelBackgroundTimer();
    }

    for (const slot of this.slots) {
      if (slot.busy || slot.retiring || slot.warming) continue;
      let nextBlob: QueuedBlobJob | undefined;
      let isForeground = false;
      let isBackground = false;
      while (true) {
        const hasBgSlot = !this.slots.some((s) => s.busy && s.background);
        const freeSlots = this.slots.filter((s) => !s.busy && !s.retiring && !s.warming).length;
        const hasNotDueBgSlot =
          hasBgSlot && (this.slots.length <= 1 ? freeSlots >= 1 : freeSlots > 1);

        let candidate: QueuedBlobJob | undefined;
        let fromFg = false;
        let fromBg = false;

        const dueBgIdx = hasBgSlot
          ? this.backgroundQueue.findIndex(
              (q) => q.job.kind !== "highlight" && !this.isAdoptingOutline(q) && this.isDue(q),
            )
          : -1;
        if (dueBgIdx !== -1) {
          candidate = this.backgroundQueue.splice(dueBgIdx, 1)[0];
          fromBg = true;
        } else {
          const fgReadyIdx = this.nextForegroundIndex();
          if (fgReadyIdx !== -1) {
            candidate = this.queue.splice(fgReadyIdx, 1)[0];
            fromFg = true;
          } else {
            const bgHlIdx = this.backgroundQueue.findIndex((q) => q.job.kind === "highlight");
            if (bgHlIdx !== -1) {
              candidate = this.backgroundQueue.splice(bgHlIdx, 1)[0];
            } else if (
              hasNotDueBgSlot &&
              !this.hasHighlightWork &&
              (this.backgroundIdleMs === 0 || this.backgroundReady)
            ) {
              const bgIdx = this.backgroundQueue.findIndex(
                (q) => q.job.kind !== "highlight" && !this.isAdoptingOutline(q),
              );
              if (bgIdx !== -1) {
                candidate = this.backgroundQueue.splice(bgIdx, 1)[0];
                fromBg = true;
              }
            }
          }
        }

        if (!candidate) break;
        if (candidate.job.kind === "outline" && candidate.outlineKey) {
          const mem = this.outlineState.store.peek(candidate.outlineKey);
          if (mem !== undefined) {
            candidate.resolveOutline?.({ outline: mem.value, failed: false });
            continue;
          }
        }
        nextBlob = candidate;
        isForeground = fromFg;
        isBackground = fromBg;
        break;
      }
      if (nextBlob) {
        const dispatchedBlob = nextBlob;
        this.incrementWaitingBackgroundSkips();
        this.incrementWaitingOutlineSkips(dispatchedBlob.job);
        slot.busy = true;
        slot.foreground = isForeground;
        slot.background = isBackground;
        this.cancelRecycle();
        slot.jobId = dispatchedBlob.job.id;
        slot.worker.ref();
        if (dispatchedBlob.resolve) {
          this.waiting.set(dispatchedBlob.job.id, (outcome) => dispatchedBlob.resolve?.(outcome));
        }
        if (dispatchedBlob.resolveOutline) {
          this.outlineState.waiting.set(dispatchedBlob.job.id, (outcome) =>
            dispatchedBlob.resolveOutline?.(outcome),
          );
        }
        if (dispatchedBlob.resolveBlocks) {
          this.blocksState.waiting.set(dispatchedBlob.job.id, (outcome) =>
            dispatchedBlob.resolveBlocks?.(outcome),
          );
        }
        if (dispatchedBlob.resolveResolve) {
          this.resolveWaiting.set(dispatchedBlob.job.id, (outcome) =>
            dispatchedBlob.resolveResolve?.(outcome),
          );
        }
        if (dispatchedBlob.resolveFlow) {
          this.flowWaiting.set(dispatchedBlob.job.id, (outcome) =>
            dispatchedBlob.resolveFlow?.(outcome),
          );
        }
        if (dispatchedBlob.resolveFormatting) {
          this.formattingState.waiting.set(dispatchedBlob.job.id, (outcome) =>
            dispatchedBlob.resolveFormatting?.(outcome),
          );
        }
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
        slot.worker.postMessage(dispatchedBlob.job);
        continue;
      }
      const nextSnippet = this.snippetQueue.shift();
      if (!nextSnippet) break;
      this.snippetQueueChars -= nextSnippet.job.text.length;
      nextSnippet.dispatched = true;
      this.incrementWaitingBackgroundSkips();
      slot.busy = true;
      slot.foreground = false;
      slot.background = false;
      this.cancelRecycle();
      slot.jobId = nextSnippet.job.id;
      slot.worker.ref();
      this.waiting.set(nextSnippet.job.id, ({ lines, failed }) => {
        this.snippetInFlight.delete(nextSnippet.key);
        if (this.stopping || nextSnippet.waiters.size === 0) {
          for (const waiter of nextSnippet.waiters) {
            waiter.cleanup();
            waiter.resolve({ status: "plain" });
          }
          nextSnippet.waiters.clear();
          return;
        }
        // A crashed worker or engine failure is transient: answer `busy` (retried,
        // never cached), not `plain`, which the client would keep for good.
        const result: HighlightSnippetResult = failed
          ? { status: "busy" }
          : lines === null
            ? { status: "plain" }
            : { status: "ok", lines };
        if (result.status !== "busy") {
          this.snippetCache.put(nextSnippet.key, { kind: "ok", value: result });
        }
        for (const waiter of nextSnippet.waiters) {
          waiter.cleanup();
          waiter.resolve(result);
        }
        nextSnippet.waiters.clear();
      });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
      slot.worker.postMessage(nextSnippet.job);
    }

    const hasPendingDispatch =
      this.hasHighlightWork || this.slots.some((s) => s.busy || s.retiring || s.warming);
    const hasNotDueNonHl = this.backgroundQueue.some(
      (q) => q.job.kind !== "highlight" && !this.isAdoptingOutline(q) && !this.isDue(q),
    );
    if (
      !hasNotDueNonHl ||
      hasPendingDispatch ||
      this.backgroundReady ||
      this.backgroundIdleMs <= 0
    ) {
      this.cancelBackgroundTimer();
      if (this.backgroundQueue.length === 0 && !this.slots.some((s) => s.busy && s.background)) {
        this.backgroundReady = false;
      }
    } else if (!this.backgroundTimer) {
      this.backgroundTimer = this.setTimer(() => {
        this.backgroundTimer = undefined;
        if (!this.hasHighlightWork) {
          this.backgroundReady = true;
        }
        this.pump();
      }, this.backgroundIdleMs);
      this.backgroundTimer.unref?.();
    }
  }
}
