// The background deepen job: a per-clone sequence of `git fetch --deepen=<k>`
// steps that turns purr's depth-limited cache clone into a complete one, so
// blame and file history stop being annotated. See
// docs/superpowers/specs/2026-09-03-shallow-clone-deepen-design.md §3.4.
//
// Why STEPPED `--deepen` rather than one `--unshallow`: each step's pack is
// committed when that step ends, so the clone is always a valid shallow clone
// one step further along. A server killed at step 7 of 12 resumes at step 8 on
// the next open with no bookkeeping at all — the clone's own `shallow` file IS
// the checkpoint. A refresh that needs the clone waits for at most one step
// (`src/fetchQueue.ts`), and a network failure retries from the current depth
// instead of from zero. The price is that the percentage is an ESTIMATE
// (commits fetched vs commits on the default branch) rather than git's exact
// object count — the right trade for the "large legacy repo" this exists for.
//
// `--deepen` and not `--unshallow` for a second reason: `--unshallow` on an
// already-complete repo is a hard error (exit 128, "does not make sense"),
// while `--deepen` is a silent no-op — so a resumable, idempotent job wants
// the latter and never needs to special-case "already full" beyond its own
// opening check.
//
// Nothing here is persisted. Progress lives in memory; the checkpoint is the
// clone.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import { fetchQueue } from "./fetchQueue.ts";
import type { FetchQueue } from "./fetchQueue.ts";
import * as git from "./git.ts";
import * as github from "./github.ts";
import { sizeOfDir } from "./storage.ts";
import type {
  ClonePayload,
  DeepenFailure,
  DeepenProgress,
  CloneHistoryState,
} from "@purr/api-types";

/* ---------------------------------------------------------------- progress */

export type ProgressPhase = "counting" | "compressing" | "receiving" | "resolving";

/** One parsed progress record off a step's stderr. */
export interface ProgressEvent {
  phase: ProgressPhase;
  percent: number;
  done: number;
  total: number;
  /** Bytes received so far in THIS step — only `Receiving objects` reports it. */
  bytes?: number;
}

const PROGRESS_PATTERNS: { phase: ProgressPhase; pattern: RegExp }[] = [
  { phase: "counting", pattern: /^remote: Counting objects:\s+(\d+)% \((\d+)\/(\d+)\)/ },
  { phase: "compressing", pattern: /^remote: Compressing objects:\s+(\d+)% \((\d+)\/(\d+)\)/ },
  {
    phase: "receiving",
    pattern: /^Receiving objects:\s+(\d+)% \((\d+)\/(\d+)\)(?:, ([\d.]+) ([KMG]i?B))?/,
  },
  { phase: "resolving", pattern: /^Resolving deltas:\s+(\d+)% \((\d+)\/(\d+)\)/ },
];

const BYTE_UNITS: Record<string, number> = {
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
};

/**
 * Parses one line of `git fetch --progress`'s stderr. Pure, and the only
 * place the grammar lives. git separates progress updates with `\r` (not
 * `\n`) and pads them with trailing spaces, so the caller splits on both and
 * trims before calling this; a line that matches nothing (the `Enumerating`/
 * `Total`/`From` lines, a warning, anything) yields null rather than a guess.
 */
export const parseProgressLine = (line: string): ProgressEvent | null => {
  const text = line.trim();
  for (const { phase, pattern } of PROGRESS_PATTERNS) {
    const match = pattern.exec(text);
    if (!match?.[1] || match[2] === undefined || match[3] === undefined) continue;
    const event: ProgressEvent = {
      phase,
      percent: Number(match[1]),
      done: Number(match[2]),
      total: Number(match[3]),
    };
    const amount = match[4];
    const unit = match[5];
    if (amount !== undefined && unit !== undefined && BYTE_UNITS[unit] !== undefined) {
      event.bytes = Math.round(Number(amount) * BYTE_UNITS[unit]);
    }
    return event;
  }
  return null;
};

/* -------------------------------------------------------------- failures */

/**
 * Patterns tried in this exact order, first match wins. `busy` is first
 * because git's `shallow.lock` message is the one failure that is somebody
 * ELSE's fetch rather than a problem with this one, and it is the only
 * classification that retries into a clone that may have finished itself.
 */
const FAILURE_PATTERNS: { failure: DeepenFailure; patterns: RegExp[] }[] = [
  { failure: "busy", patterns: [/shallow\.lock': File exists/] },
  { failure: "disk", patterns: [/No space left on device/] },
  {
    failure: "auth",
    patterns: [
      /Authentication failed/,
      /could not read Username/,
      /HTTP 401/,
      /HTTP 403/,
      /Repository not found/,
    ],
  },
  {
    failure: "network",
    patterns: [
      /Could not resolve host/,
      /Failed to connect/,
      /Connection timed out/,
      /early EOF/,
      /RPC failed/,
      /remote end hung up/,
      /Recv failure/,
    ],
  },
  { failure: "gone", patterns: [/cannot change to/, /not a git repository/] },
];

export const classifyStepFailure = (stderr: string): DeepenFailure => {
  for (const { failure, patterns } of FAILURE_PATTERNS) {
    if (patterns.some((pattern) => pattern.test(stderr))) return failure;
  }
  return "unknown";
};

/**
 * The backoff schedule per classification, in ms. An empty list means "no
 * retry" — a full disk, a refused auth, or a clone that has been evicted out
 * from under the job will not fix themselves, and a retry loop against any of
 * them is just noise.
 */
const RETRY_SCHEDULE: Record<DeepenFailure, number[]> = {
  busy: [30_000],
  network: [10_000, 60_000, 300_000],
  disk: [],
  auth: [],
  gone: [],
  unknown: [],
};

/** How much of git's own words an `unknown` failure is allowed to quote. */
const MAX_QUOTED_STDERR = 160;

/**
 * The one line of git's stderr worth showing a user.
 *
 * git separates PROGRESS updates with `\r`, not `\n`, so a whole fetch's
 * progress stream is ONE newline-delimited "line" — splitting on `\n` and
 * taking the first non-empty piece therefore quoted every
 * `Receiving objects: NN% (…)` update ever emitted, hundreds of them, into the
 * UI's failure banner (found by looking at the real banner in a browser).
 * Split on BOTH, prefer git's own `fatal:`/`error:` line — the LAST one, since
 * a fetch can warn before it fails — fall back to the last non-empty segment,
 * and cap the length: a failure message is a sentence, not a transcript.
 */
export const stderrSummary = (stderr: string): string => {
  const segments = stderr
    .split(/[\r\n]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  const diagnostic = segments.filter((segment) => /^(?:fatal|error):/.test(segment));
  const chosen = diagnostic[diagnostic.length - 1] ?? segments[segments.length - 1] ?? "";
  return chosen.length > MAX_QUOTED_STDERR ? `${chosen.slice(0, MAX_QUOTED_STDERR - 1)}…` : chosen;
};

/** The user-facing sentence for each classification (design §3.4.7). */
export const failureMessage = (failure: DeepenFailure, stderr: string): string => {
  const summary = stderrSummary(stderr);
  switch (failure) {
    case "busy":
      return "Another purr is downloading this repo's history.";
    case "disk":
      return "Not enough disk space to download the full history. Free some space or lower the cache cap in Settings → Storage, then Retry.";
    case "auth":
      return "GitHub refused the download — check `gh auth status`, then Retry.";
    case "network":
      return "Couldn't download the full history — you may be offline. Retry when connected.";
    case "gone":
      return "This repo's local clone is gone — reopening the PR will re-clone it.";
    default:
      return `Couldn't download the full history — ${summary || "unknown error"}. Retry.`;
  }
};

/* ------------------------------------------------------------------ spawn */

/** A running step: its collected result, and a way to end it early. */
export interface StepHandle {
  done: Promise<{ status: number | null; signal: string | null; stderr: string }>;
  kill: (signal: NodeJS.Signals) => void;
}

/** How a step is started — injectable, so the loop can be driven without git. */
export type DeepenSpawn = (args: string[], onStderr: (chunk: string) => void) => StepHandle;

/**
 * The real thing: `git <args>` with stderr piped and parsed for progress.
 * Exported so a test can wrap it (to shrink the step, to fail the first two
 * attempts, to kill the third child) while still driving real git.
 */
export const spawnDeepenStep: DeepenSpawn = (args, onStderr) => {
  const child = spawn("git", args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    // Bounded: a long fetch emits thousands of progress updates, and only the
    // tail matters for a failure message.
    stderr = `${stderr}${chunk}`.slice(-8192);
    onStderr(chunk);
  });
  return {
    done: new Promise((resolve) => {
      child.on("error", (error) => resolve({ status: null, signal: null, stderr: error.message }));
      child.on("close", (status, signal) => resolve({ status, signal, stderr }));
    }),
    kill: (signal) => child.kill(signal),
  };
};

/* ------------------------------------------------------------------- loop */

/** `git fetch`'s "just complete this clone" flag — the job's finishing fetch. */
const UNSHALLOW = "--unshallow";

/**
 * How many `--deepen` steps to take before finishing with one `--unshallow`.
 *
 * Stepping only pays while few steps are needed: each step is its own
 * negotiation over EVERY branch, and the server re-sends objects it cannot
 * prove the client has across a shallow boundary. Measured against
 * `rails/rails` (603 branches, 99,550 commits, 282 MB as a single bare clone):
 * twelve `--deepen` steps had received 735 MB into 16 packs — 1.3 GB on
 * disk — and the clone was STILL shallow, because a root is only unshallowed
 * by deepening far enough along one of the 603 refs that reaches it.
 *
 * So the resumability the stepped loop buys is capped: after this many steps
 * one `--unshallow` completes the clone in a single negotiation, at roughly
 * the cost of the clone purr was avoiding in the first place. The common case
 * is unaffected — measured, `cli/cli` finishes in one step and
 * `vitest-dev/vitest` in six.
 */
export const MAX_DEEPEN_STEPS = 8;

/** The first step's size, and the ceiling/floor the adaptive controller moves between. */
export const FIRST_STEP = 100;
export const MAX_STEP = 4000;
export const MIN_STEP = 50;
/** A step faster than this doubles the next one; slower than the other, halves it. */
const FAST_STEP_MS = 10_000;
const SLOW_STEP_MS = 60_000;

/**
 * `--deepen=k` adds k generations along EVERY parent path from every head, so
 * in a wide DAG a large k can be most of the history in one go (`cli/cli`
 * completed in a single 1000-step). Starting small keeps the first steps short
 * — a quick first progress update and frequent lock releases — and doubling
 * while steps stay fast converges on a step long enough not to waste a
 * negotiation round trip per generation.
 */
export const nextStep = (step: number, durationMs: number): number => {
  if (durationMs < FAST_STEP_MS) return Math.min(step * 2, MAX_STEP);
  if (durationMs > SLOW_STEP_MS) return Math.max(Math.floor(step / 2), MIN_STEP);
  return step;
};

/**
 * The whole-job estimate. Clamped at 99 and never 100: `full` is the
 * completion signal, and the numerator counts commits across ALL branches
 * while the denominator is the default branch alone, so the ratio can legally
 * exceed 1 before the job is actually done. Null when the denominator is
 * unknown (the one GraphQL call failed) — the UI then shows "N commits so
 * far" instead of a bar.
 */
export const jobPercent = (commitsLocal: number, commitsTotal: number | null): number | null =>
  commitsTotal !== null && commitsTotal > 0
    ? Math.max(0, Math.min(99, Math.round((100 * commitsLocal) / commitsTotal)))
    : null;

export interface DeepenerOptions {
  queue?: FetchQueue;
  now?: () => number;
  spawn?: DeepenSpawn;
  /** Commits on the repo's default branch — the progress denominator. One call per job. */
  commitsTotal?: (repo: string) => Promise<number | null>;
  /** The storage janitor's cap-only sweep, fired once when a job completes. */
  onCloneComplete?: (dir: string) => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  isShallow?: (dir: string) => boolean;
  commitsLocal?: (dir: string) => number;
  shallowRoots?: (dir: string) => Set<string>;
  sizeOf?: (dir: string) => number;
  exists?: (dir: string) => boolean;
}

export interface Deepener {
  /**
   * Idempotent: returns the running job for `dir`, or starts one. A no-op
   * (reporting `full`) when the clone is not shallow — including on a clone
   * that finished while nobody was looking.
   */
  ensure: (dir: string, repo: string) => ClonePayload;
  /** The current state without ever starting anything. */
  state: (dir: string, repo: string) => ClonePayload;
  /** Dirs with a job in flight — unioned into the storage janitor's protected set. */
  activeDirs: () => Set<string>;
  /**
   * SIGTERM every in-flight step and mark those jobs `shallow`, NOT `failed`:
   * the clone is a perfectly valid shallow clone at whatever depth it reached,
   * and the next open resumes from there. Wired to `server.on("close")`.
   *
   * Deliberately not "unref the child and let it finish": an orphan git
   * writing into a cache directory that the NEXT purr instance's at-start
   * sweep might rename out from under it is exactly the cross-process race
   * the storage design exists to avoid.
   */
  stopAll: () => void;
}

interface Job {
  repo: string;
  state: CloneHistoryState;
  progress: DeepenProgress | null;
  error: string | null;
  failure: DeepenFailure | null;
  updatedAt: string | null;
  running: boolean;
  child: StepHandle | null;
  stopped: boolean;
}

const defaultCommitsTotal = async (repo: string): Promise<number | null> =>
  github.defaultBranchCommitCount(repo);

export const createDeepener = (options: DeepenerOptions = {}): Deepener => {
  const queue = options.queue ?? fetchQueue;
  const now = options.now ?? Date.now;
  const spawnStep = options.spawn ?? spawnDeepenStep;
  const commitsTotalOf = options.commitsTotal ?? defaultCommitsTotal;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // Unref'd: a pending retry must never hold the process open.
        setTimeout(resolve, ms).unref();
      }));
  const isShallow = options.isShallow ?? git.isShallowRepository;
  const rootsOf = options.shallowRoots ?? git.shallowRoots;
  const sizeOf = options.sizeOf ?? sizeOfDir;
  const exists = options.exists ?? existsSync;
  const commitsLocalOf =
    options.commitsLocal ??
    ((dir: string) =>
      Number(git.gitOrNull("-C", dir, "rev-list", "--count", "--all")?.trim() || 0));

  const jobs = new Map<string, Job>();
  const stamp = (): string => new Date(now()).toISOString();

  const payloadOf = (dir: string, job: Job): ClonePayload => ({
    repo: job.repo,
    state: job.state,
    progress: job.state === "deepening" ? job.progress : null,
    error: job.state === "failed" ? job.error : null,
    failure: job.state === "failed" ? job.failure : null,
    bytes: sizeOf(dir),
    updatedAt: job.updatedAt,
  });

  /** One `--deepen=<step>` fetch, taken through the queue as a BACKGROUND section. */
  const runStep = async (
    dir: string,
    job: Job,
    /** `--deepen=<k>`, or `--unshallow` for the finishing fetch. */
    depth: string,
  ): Promise<{ status: number | null; signal: string | null; stderr: string; ms: number }> => {
    const startedAt = now();
    const result = await queue.runExclusive(dir, { background: true }, () => {
      // `Receiving objects`' byte figure is cumulative WITHIN a step, so the
      // job's own total advances by the delta rather than by the reading.
      let lastBytes = 0;
      const handle = spawnStep(
        [
          "-C",
          dir,
          "fetch",
          "--progress",
          depth,
          "origin",
          // Parity with `gh repo clone --bare`, which populates every branch —
          // and necessary: a shallow root is only unshallowed by deepening a
          // ref it is reachable from.
          "+refs/heads/*:refs/heads/*",
        ],
        (chunk) => {
          // git separates progress updates with `\r`, not `\n`.
          for (const line of chunk.split(/[\r\n]/)) {
            const event = parseProgressLine(line);
            if (!event || !job.progress) continue;
            job.progress.phase = event.phase;
            if (event.phase === "receiving") {
              job.progress.objectsDone = event.done;
              job.progress.objectsTotal = event.total;
              if (event.bytes !== undefined) {
                job.progress.bytesReceived = job.progress.bytesReceived + event.bytes - lastBytes;
                lastBytes = event.bytes;
              }
            }
          }
        },
      );
      job.child = handle;
      return handle.done;
    });
    job.child = null;
    return { ...result, ms: now() - startedAt };
  };

  const fail = (job: Job, failure: DeepenFailure, stderr: string): void => {
    job.state = "failed";
    job.failure = failure;
    job.error = failureMessage(failure, stderr);
    job.progress = null;
    job.updatedAt = stamp();
  };

  const finish = async (dir: string, job: Job): Promise<void> => {
    job.state = "full";
    job.progress = null;
    job.error = null;
    job.failure = null;
    job.updatedAt = stamp();
    try {
      // This is the one moment the bytes actually land, so it is the one
      // moment a size-cap sweep needs to run without a timer. It may evict
      // OTHER idle clones to make room — never this one, whose session is open.
      await options.onCloneComplete?.(dir);
    } catch (error) {
      console.error(
        `purr: post-deepen sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const loop = async (dir: string, job: Job): Promise<void> => {
    const commitsTotal = await commitsTotalOf(job.repo).catch(() => null);
    if (job.progress) job.progress.commitsTotal = commitsTotal;
    let step = FIRST_STEP;
    let attempt = 0;
    let steps = 0;
    let roots = rootsOf(dir);
    // Becomes `--unshallow` once stepping stops paying — see MAX_DEEPEN_STEPS.
    let depth = `--deepen=${step}`;
    while (!job.stopped && isShallow(dir)) {
      if (job.progress) {
        job.progress.step += 1;
        job.progress.phase = "counting";
        job.progress.objectsDone = 0;
        job.progress.objectsTotal = 0;
      }
      const result = await runStep(dir, job, depth);
      if (job.stopped) break;
      // A step ended by a signal was cancelled, not broken: the clone is
      // still a valid shallow clone, so the job simply stops here.
      if (result.signal !== null) {
        job.state = "shallow";
        job.progress = null;
        job.updatedAt = stamp();
        return;
      }
      if (result.status !== 0) {
        const failure = classifyStepFailure(result.stderr);
        const schedule = RETRY_SCHEDULE[failure];
        const delay = schedule[attempt];
        if (delay === undefined) return fail(job, failure, result.stderr);
        attempt += 1;
        job.updatedAt = stamp();
        await sleep(delay);
        continue;
      }
      attempt = 0;
      steps += 1;
      const after = commitsLocalOf(dir);
      if (job.progress) {
        job.progress.commitsLocal = after;
        job.progress.percent = jobPercent(after, commitsTotal);
        job.progress.phase = "between-steps";
      }
      job.updatedAt = stamp();
      if (!isShallow(dir)) break;

      // Progress is measured in SHALLOW ROOTS removed, not in commits arrived:
      // the roots are what makes blame and history annotated, and a step can
      // bring plenty of commits while leaving every root exactly where it was.
      const remaining = rootsOf(dir);
      const shrank = [...roots].some((oid) => !remaining.has(oid));
      roots = remaining;

      // The finishing fetch already ran and the clone is STILL shallow: those
      // roots are reachable only from refs this repo no longer publishes, and
      // nothing purr can fetch will resolve them. The review itself is
      // unaffected — the PR's own commits were verified present when it was
      // fetched — so this is a failed DOWNLOAD, not a broken session.
      if (depth === UNSHALLOW) {
        return fail(
          job,
          "unknown",
          `${remaining.size} shallow root(s) remain after an unshallow fetch — they are reachable only from refs this repo no longer publishes`,
        );
      }
      if (!shrank || steps >= MAX_DEEPEN_STEPS) {
        depth = UNSHALLOW;
        continue;
      }
      step = nextStep(step, result.ms);
      depth = `--deepen=${step}`;
    }
    if (job.stopped) {
      job.state = "shallow";
      job.progress = null;
      job.updatedAt = stamp();
      return;
    }
    await finish(dir, job);
  };

  const observedState = (dir: string): CloneHistoryState => (isShallow(dir) ? "shallow" : "full");

  const record = (dir: string, repo: string): Job => {
    const existing = jobs.get(dir);
    if (existing) {
      existing.repo = repo;
      return existing;
    }
    const job: Job = {
      repo,
      state: observedState(dir),
      progress: null,
      error: null,
      failure: null,
      updatedAt: null,
      running: false,
      child: null,
      stopped: false,
    };
    jobs.set(dir, job);
    return job;
  };

  return {
    state: (dir, repo) => {
      const job = record(dir, repo);
      // A job that is not running re-derives its answer from the clone every
      // time: another process (or another purr) may have deepened it, and
      // `is-shallow-repository` is the single source of truth.
      if (!job.running && job.state !== "failed") job.state = observedState(dir);
      return payloadOf(dir, job);
    },

    ensure: (dir, repo) => {
      const job = record(dir, repo);
      if (job.running) return payloadOf(dir, job);
      if (!exists(dir) || !isShallow(dir)) {
        job.state = observedState(dir);
        return payloadOf(dir, job);
      }
      job.state = "deepening";
      job.stopped = false;
      job.error = null;
      job.failure = null;
      job.running = true;
      job.progress = {
        phase: "counting",
        percent: null,
        commitsLocal: commitsLocalOf(dir),
        commitsTotal: null,
        objectsDone: 0,
        objectsTotal: 0,
        bytesReceived: 0,
        step: 0,
        startedAt: stamp(),
      };
      void loop(dir, job)
        .catch((error: unknown) => {
          // The loop's own failures are classified inside it; anything that
          // escapes is a purr bug and must not become an unhandled rejection.
          fail(job, "unknown", error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          job.running = false;
        });
      return payloadOf(dir, job);
    },

    activeDirs: () => new Set([...jobs].filter(([, job]) => job.running).map(([dir]) => dir)),

    stopAll: () => {
      for (const job of jobs.values()) {
        if (!job.running) continue;
        job.stopped = true;
        job.child?.kill("SIGTERM");
        job.state = "shallow";
        job.progress = null;
        job.running = false;
      }
    },
  };
};
