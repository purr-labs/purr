// The background deepen job: a per-clone sequence of `git fetch --deepen=<k>`
// steps that turns purr's depth-limited cache clone into a complete one, so
// blame and file history stop being annotated.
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

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { fetchQueue } from "./fetchQueue.ts";
import type { FetchQueue } from "./fetchQueue.ts";
import * as git from "./git.ts";
import { gitEnv, spawnGit } from "./git.ts";
import type { GitHub } from "./github.ts";
import { AccountChangedError, type Lease } from "./account/account.ts";
import { gitAuth, purrGitConfig, verifyUrlUnchanged, canonicalHttpsUrl } from "./gitAuth.ts";
import { sizeOfDir } from "./storage.ts";
import { createCache, type DisposerScope } from "./cache.ts";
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
      return "GitHub refused purr's credentials for this repository";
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
export type DeepenSpawn = (
  args: string[],
  onStderr: (chunk: string) => void,
  options?: { env?: NodeJS.ProcessEnv },
) => StepHandle;

/**
 * The real thing: `git <args>` with stderr piped and parsed for progress.
 * Exported so a test can wrap it (to shrink the step, to fail the first two
 * attempts, to kill the third child) while still driving real git.
 */
export const spawnDeepenStep: DeepenSpawn = (args, onStderr, options) => {
  const child = spawnGit(args, {
    stdio: ["ignore", "ignore", "pipe"],
    // Never let a step block on a credential prompt: it would hold this
    // clone's fetch-queue lane forever. See `git.gitEnv`.
    env: gitEnv(),
    ...options,
    // Its own process GROUP, so `stopAll` can signal the whole tree. `git
    // fetch` over https does the transfer in a `git-remote-https` child which
    // in turn runs `curl`; SIGTERM to git alone leaves those running, still
    // writing a pack into a cache directory the next purr instance's at-start
    // sweep may rename away.
    detached: true,
  });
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
    // The GROUP, negated pid — `detached: true` above made the child its own
    // group leader precisely so this reaches `git-remote-https`/`curl` too.
    // Falls back to the child alone if the group is already gone (ESRCH).
    kill: (signal) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    },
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

/**
 * The biggest repository purr will finish downloading WITHOUT being asked.
 *
 * The finishing `--unshallow` is one negotiation for the whole remaining
 * history — on a large monorepo that is gigabytes, started by nothing more
 * than opening a PR, with no estimate in front of the user and (before this)
 * no way to stop it. Above this size the job stops in state `large` and the UI
 * offers the download with its size named; below it, nothing changes.
 *
 * `PURR_HISTORY=eager` is exempt: that policy means "clone the whole thing up
 * front", which is consent by configuration. So is an explicit Download now,
 * which arrives with `consented`.
 */
export const DEFAULT_HISTORY_AUTO_MAX_BYTES = 500 * 1024 * 1024;

/** `PURR_HISTORY_AUTO_MAX` in megabytes, or the default. */
export const historyAutoMaxBytes = (): number => {
  const raw = process.env.PURR_HISTORY_AUTO_MAX;
  if (raw === undefined) return DEFAULT_HISTORY_AUTO_MAX_BYTES;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb < 0) return DEFAULT_HISTORY_AUTO_MAX_BYTES;
  // `0` means "no automatic finishing at all", which is a legitimate answer on
  // a metered connection.
  return mb * 1024 * 1024;
};

/** Debris a killed fetch leaves in `objects/pack/` — git's own prune waits two weeks. */
const TEMP_PACK_PATTERN = /^tmp_(?:pack|idx)_/;

/**
 * Removes partial pack/index files left by a fetch that was killed rather than
 * finished. Safe only when no fetch of ours is running in `dir`, which is why
 * every caller holds that clone's fetch-queue lane: anything still present
 * then belongs to a run that is already over.
 *
 * Exported so `storage.ts` can share the pattern — the same files were also
 * being counted as cache usage by the inventory, which made a SIGKILLed step
 * look like permanent disk consumption.
 */
export const reapTempPacks = (dir: string): number => {
  const packDir = join(dir, "objects", "pack");
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(packDir);
  } catch {
    return 0; // no pack dir yet, or the clone is gone
  }
  for (const entry of entries) {
    if (!TEMP_PACK_PATTERN.test(entry)) continue;
    try {
      rmSync(join(packDir, entry), { force: true });
      removed += 1;
    } catch {
      // Locked or vanished; the next step tries again.
    }
  }
  return removed;
};

/** A size for a sentence a user reads — "1.2 GB", "620 MB". */
export const formatApproxMb = (bytes: number): string =>
  bytes >= 1024 * 1024 * 1024
    ? `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
    : `${Math.round(bytes / 1024 / 1024)} MB`;

/** SIGTERMs a step if there is one, swallowing the "already gone" race. */
const killStep = (handle: StepHandle | null): void => {
  try {
    handle?.kill("SIGTERM");
  } catch {
    // Already exited between the check and the signal.
  }
};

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
  /** The client a job fetches through when its `ensure` names none (the default identity's). */
  github: GitHub;
  scope: DisposerScope;
  queue?: FetchQueue;
  now?: () => number;
  spawn?: DeepenSpawn;
  /** Commits on the repo's default branch — the progress denominator. One call per job. */
  commitsTotal?: (repo: string) => Promise<number | null>;
  /**
   * The repo's size and commit count in one call — the progress denominator
   * AND the consent gate's number. Defaults to `github.repositoryScale`;
   * `commitsTotal` (kept for tests that only care about the denominator) wins
   * over it when both are given.
   */
  scale?: (repo: string) => Promise<{ commits: number | null; bytes: number | null }>;
  /** The automatic-finish size cap; defaults to `historyAutoMaxBytes()`. */
  autoMaxBytes?: () => number;
  /** Whether the run's policy is `eager` (exempt from the size cap). */
  eager?: () => boolean;
  /** The storage janitor's cap-only sweep, fired once when a job completes. */
  onCloneComplete?: (dir: string) => void | Promise<void>;
  /**
   * Fired on every state transition of a clone's job (start, step boundary,
   * cancel, completion, `large`, failure) — the storage janitor's cache
   * invalidation hook, so Settings → Storage never shows a stale row around a
   * transition. Cheap and synchronous; NOT a progress feed (bytes and
   * percentages move far faster than this fires).
   */
  onTransition?: (dir: string) => void;
  sleep?: (ms: number) => Promise<void>;
  isShallow?: (dir: string) => boolean | Promise<boolean>;
  commitsLocal?: (dir: string) => number | Promise<number>;
  shallowRoots?: (dir: string) => Set<string> | Promise<Set<string>>;
  /** How long `state()`'s size/shallow reads are reused; defaults to 2s. */
  readCacheTtlMs?: number;
  /**
   * How many `--deepen` steps to take before finishing with one `--unshallow`;
   * defaults to `MAX_DEEPEN_STEPS`. Injectable so a test can exercise a longer
   * (or shorter) escalation than the shipped cap — the loop is ALSO bounded by
   * a hard `MAX_DEEPEN_STEPS + 1` fetch guard that no correct configuration
   * reaches (see the loop).
   */
  maxSteps?: number;
  /** Drops shallow boundaries whose parents are already local — see `git.ungraftReachableRoots`. */
  ungraft?: (dir: string) => void | Promise<void>;
  sizeOf?: (dir: string) => number;
  exists?: (dir: string) => boolean;
}

export interface EnsureOptions {
  /**
   * The user asked for this download explicitly (Download now / Retry), so the
   * size gate does not apply. An automatic trigger passes nothing.
   */
  consented?: boolean;
  /**
   * The client the job's reads and fetches go through: the identity of the session it was
   * started for (spec §8.3). Defaults to `DeepenerOptions.github`. A job already running keeps
   * the client it started with.
   */
  github?: GitHub;
}

export interface Deepener {
  /**
   * Idempotent: returns the running job for `dir`, or starts one. A no-op
   * (reporting `full`) when the clone is not shallow — including on a clone
   * that finished while nobody was looking.
   */
  ensure: (dir: string, repo: string, options?: EnsureOptions) => Promise<ClonePayload>;
  /** The current state without ever starting anything. */
  state: (dir: string, repo: string) => Promise<ClonePayload>;
  /**
   * SIGTERMs this clone's step and leaves the job `shallow` — resumable, since
   * every completed step's pack is already committed. The user's answer to a
   * download that turned out to be bigger or slower than they wanted.
   */
  cancel: (dir: string, repo: string) => Promise<ClonePayload>;
  /**
   * Dirs with a job in flight, or with an `ensure` that has yet to say whether it starts one —
   * unioned into the storage janitor's protected set.
   */
  activeDirs: () => Set<string>;
  /**
   * Whether this clone's job is in its finishing `--unshallow` — one fetch of
   * ALL the remaining history, so the only wait on the clone's fetch lane that
   * is not bounded by a step ending. A foreground fetch reads this to decide
   * whether waiting has a clock on it at all (`review.LANE_WAIT_MS`, design
   * §3.4.3): waiting for a STEP never does.
   */
  finishing: (dir: string) => boolean;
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
  /**
   * Stops every job running through `github`, as `stopAll` does, and forgets that client: its
   * identity was removed, so its account never becomes writable again and a job waiting on it
   * would hold the clone forever. The next `ensure` reclaims the clone with a live client.
   */
  release: (github: GitHub) => void;
  /**
   * Subscribes to "a clone's history completed" (design 2026-09-24 §5) —
   * fired right after `onCloneComplete`, once per clone that finishes. Returns
   * an unsubscribe function.
   */
  onComplete: (listener: (dir: string) => void) => () => void;
}

/**
 * What one step resolves with. `after` is the graph snapshot taken while the
 * step still held the clone's fetch lane — null when the step did not complete
 * (a signal, a non-zero exit, or a claim lost before it even spawned).
 */
interface StepOutcome {
  status: number | null;
  signal: string | null;
  stderr: string;
  after: { commitsLocal: number; shallow: boolean; roots: Set<string> } | null;
  ms: number;
}

interface Job {
  repo: string;
  state: CloneHistoryState;
  progress: DeepenProgress | null;
  error: string | null;
  failure: DeepenFailure | null;
  updatedAt: string | null;
  running: boolean;
  /**
   * How many `ensure` calls have not answered yet. They read the clone before they start its job,
   * and it must not be deleted under them (`activeDirs`). It is no state of the download: nothing
   * is downloading yet.
   */
  starting: number;
  child: StepHandle | null;
  stopped: boolean;
  /** GitHub's reported size for the repo, once asked; the `large` state's number. */
  remoteBytes: number | null;
  /** The job is in its finishing `--unshallow` — no more steps to measure against. */
  finishing: boolean;
  /** This run was asked for explicitly, so the size gate does not apply. */
  consented: boolean;
  /**
   * The size gate has already stopped this clone once. Remembered ACROSS a
   * `cancel` (which re-derives `shallow` from the clone, as it must — the clone
   * really is a valid shallow clone) so that the next AUTOMATIC trigger declines
   * again without spending a step and a `repositoryScale` call to rediscover a
   * decision this process already made. An explicit request still overrides it.
   */
  largeSeen: boolean;
  /**
   * Who is allowed to act on this job right now. Every `ensure` that starts a
   * loop mints a fresh token and claims the job with it; `stopAll` and `cancel`
   * replace it with one nobody holds. A loop spawns, and writes to the job,
   * only while it still holds the token — which closes three races a boolean
   * cannot:
   *
   * - a step already QUEUED on the fetch lane when `stopAll` ran would spawn
   *   afterwards, with nothing left to SIGTERM (the handle is stored BY the
   *   spawn, and `stopAll` had already looked);
   * - an `ensure` after `stopAll` — a Retry click racing shutdown — starts a
   *   second loop while the first is still unwinding, and the stale one's
   *   "cancelled" bookkeeping then reports the LIVE job as stopped;
   * - an `ensure` still in its preflight reads when the job was cancelled or
   *   stopped would start it again after: it notes the token before reading,
   *   and starts only if nobody has acted on the job since.
   *
   * A token rather than a counter so that claiming is the only way to run at
   * all: a loop that was never handed one cannot proceed, instead of silently
   * sharing a number with its predecessor.
   */
  owner: object;
  /** The clone's first observed state, read once when the record is made. */
  ready: Promise<void>;
  /** The client the running (or last) loop reads and fetches through: its `ensure`'s. */
  github: GitHub;
}

/** A job's state read fresh, where control flow would narrow it across an await. */
const currentState = (job: Job): CloneHistoryState => job.state;

export const createDeepener = (options: DeepenerOptions): Deepener => {
  const queue = options.queue ?? fetchQueue;
  const now = options.now ?? Date.now;
  const spawnStep = options.spawn ?? spawnDeepenStep;
  if (!options.scale && !options.github.repositoryScale) {
    throw new Error("createDeepener requires scale option or github.repositoryScale");
  }
  /** The repo's scale, asked through the job's client unless a test injects it. */
  const scaleOf = (job: Job): Promise<{ commits: number | null; bytes: number | null }> =>
    (options.scale ?? job.github.repositoryScale)?.(job.repo) ??
    Promise.resolve({ commits: null, bytes: null });
  const autoMaxBytes = options.autoMaxBytes ?? historyAutoMaxBytes;
  const isEager = options.eager ?? (() => false);
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // Unref'd: a pending retry must never hold the process open.
        setTimeout(resolve, ms).unref();
      }));
  const rawIsShallow = options.isShallow ?? git.isShallowRepository;
  /** The job's own reads are always fresh — it is the thing doing the changing. */
  const isShallow = async (dir: string): Promise<boolean> => rawIsShallow(dir);
  const rootsOf = async (dir: string): Promise<Set<string>> =>
    (options.shallowRoots ?? git.shallowRoots)(dir);
  const ungraft = async (dir: string): Promise<void> => {
    if (options.ungraft) await options.ungraft(dir);
    else await git.ungraftReachableRoots(dir);
  };
  const rawSizeOf = options.sizeOf ?? sizeOfDir;
  /**
   * How long a clone's size and shallow-state reads are reused. The UI polls
   * this route once a second while a download runs, and each uncached answer
   * was a `rev-parse --is-shallow-repository` spawn plus a RECURSIVE walk of
   * the whole clone — on a 1 GB repo with tens of thousands of loose objects
   * that is not a poll, it is a background job of its own. Nothing here changes
   * faster than a step boundary anyway.
   */
  const readCacheTtlMs = options.readCacheTtlMs ?? 2_000;
  const scope = options.scope;
  const reads = createCache<string, { bytes: number; shallow: boolean }>(
    {
      name: "deepen-reads",
      invalidation: {
        on: "never",
        why: "short local disk stat cache invalidated by git fetch",
      },
      okTtlMs: readCacheTtlMs,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope, now },
    (k) => k,
  );
  const readsFor = async (dir: string): Promise<{ bytes: number; shallow: boolean }> => {
    const answer = await reads.get(dir, async () => {
      const shallow = await rawIsShallow(dir);
      return { kind: "ok", value: { bytes: rawSizeOf(dir), shallow } };
    });
    return answer.value;
  };
  /** Drops the cached read for `dir` — after any fetch, which can change both. */
  const invalidateReads = (dir: string): void => {
    reads.delete(dir);
  };
  const exists = options.exists ?? existsSync;
  const commitsLocalOf =
    options.commitsLocal ??
    (async (dir: string) => {
      // `--all` alone answers 0 for the whole of the first step: the depth fetch
      // that opened the PR wrote no ref at all, only `FETCH_HEAD` (it fetches
      // `pull/N/head` with no destination), so a clone that already held the
      // PR's commits reported none of them and the UI had "0 commits" as the
      // only thing it could say. Counted together — `rev-list` unions its revs,
      // so nothing is double-counted once a step writes `refs/heads/*`.
      const withFetchHead = await git.gitOrNull(
        "-C",
        dir,
        "rev-list",
        "--count",
        "--all",
        "FETCH_HEAD",
      );
      // No `FETCH_HEAD` (a clone purr did not fetch into this run) makes that
      // whole command fail, not just skip the rev — fall back to `--all`.
      const raw = withFetchHead ?? (await git.gitOrNull("-C", dir, "rev-list", "--count", "--all"));
      return Number(raw?.trim() || 0);
    });

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: deepen unshallow jobs
  const jobs = new Map<string, Job>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: deepen completion listeners
  const completeListeners = new Set<(dir: string) => void>();
  const stamp = (): string => new Date(now()).toISOString();
  /**
   * Every point where a clone's history state CHANGES, announced once. The
   * storage janitor's inventory is a 60 s cache keyed on nothing but time, so
   * without this a `Download now` left the Settings row saying `shallow` (with
   * its Download button, and no 2 s poll armed to correct it) for up to a
   * minute, and completion left it saying `downloading · 12%` for another.
   */
  const notifyTransition = (dir: string): void => {
    options.onTransition?.(dir);
  };

  /**
   * The job as it stands when asked: its fields are read before the size read
   * awaits, so a step that lands meanwhile cannot leak into this answer.
   */
  const payloadOf = async (dir: string, job: Job): Promise<ClonePayload> => {
    const progress = job.state === "deepening" && job.progress ? { ...job.progress } : null;
    const snapshot = {
      repo: job.repo,
      state: job.state,
      progress,
      error: job.state === "failed" || job.state === "large" ? job.error : null,
      failure: job.state === "failed" ? job.failure : null,
      remoteBytes: job.remoteBytes,
      finishing: job.state === "deepening" && job.finishing,
      updatedAt: job.updatedAt,
    };
    return { ...snapshot, bytes: (await readsFor(dir)).bytes };
  };

  /**
   * One `--deepen=<step>` fetch, taken through the queue as a BACKGROUND
   * section. `token` is the claim the scheduling loop holds: if `stopAll` ran
   * while this was queued on the lane, the spawn is skipped entirely rather
   * than starting a child nobody holds a handle to.
   */
  const runStep = async (
    dir: string,
    job: Job,
    /** `--deepen=<k>`, or `--unshallow` for the finishing fetch. */
    depth: string,
    token: object,
  ): Promise<StepOutcome> => {
    const startedAt = now();
    // The job's client as this step starts: a newer `ensure` that changes it also takes the
    // claim, and this step then declines.
    const { account } = job.github;
    const rawOrigin = (await git.gitOrNull("-C", dir, "config", "remote.origin.url"))?.trim();
    const isLocalPathRemote = Boolean(
      rawOrigin && (rawOrigin.startsWith("/") || rawOrigin.startsWith("file:")),
    );

    if (!isLocalPathRemote) {
      while (!account.canWrite() && !job.stopped && job.owner === token) {
        try {
          await account.whenWritable();
        } catch {
          if (account.canWrite()) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      if (job.owner !== token || job.stopped) {
        return { status: null, signal: "SIGTERM", stderr: "", after: null, ms: 0 };
      }
    }

    let lease: Lease | null = null;
    if (!isLocalPathRemote) {
      try {
        lease = await account.lease();
      } catch {
        return { status: null, signal: "SIGTERM", stderr: "", after: null, ms: 0 };
      }
    }

    const result = await queue.runExclusive(
      dir,
      {
        background: true,
        account,
        lease,
      },
      async (): Promise<Omit<StepOutcome, "ms">> => {
        if (job.owner !== token || job.stopped) {
          return { status: null, signal: "SIGTERM", stderr: "", after: null };
        }
        // A step SIGKILLed (or a process killed outright) leaves a partial
        // `tmp_pack_*`/`tmp_idx_*` in `objects/pack/` that git's own prune only
        // reaps after two weeks — and that `scanCache` counts as cache usage
        // the whole time. Removed here, under the lane, so no fetch of ours is
        // holding one: anything still present at the START of a step belongs to
        // a run that is already over.
        reapTempPacks(dir);
        // `Receiving objects`' byte figure is cumulative WITHIN a step, so the
        // job's own total advances by the delta rather than by the reading.
        let lastBytes = 0;

        let fetchTarget = "origin";
        let authEnv: NodeJS.ProcessEnv | undefined = undefined;
        let authArgs: string[] = [];

        if (!isLocalPathRemote) {
          const host = account.host().host;
          // What the origin names, which for a renamed repository is its old name. Never the name
          // asked for in its stead: a fetch rewrites the clone's branches.
          const repo = await git.remoteRepoOf(dir, host);
          if (!repo) {
            const stderr = `the clone's origin is no repository of ${host}`;
            return { status: 1, signal: null, stderr, after: null };
          }
          const canonicalUrl = canonicalHttpsUrl(host, repo);
          const configPath = await purrGitConfig({
            git: git.defaultGitRunner,
            scope: options.scope,
          });
          const auth = gitAuth(lease, canonicalUrl, configPath);
          const unchanged = await verifyUrlUnchanged(canonicalUrl, {
            cwd: dir,
            env: auth.env,
            args: auth.args,
          });
          const finalAuth = unchanged ? auth : gitAuth(null, canonicalUrl, configPath);
          fetchTarget = canonicalUrl;
          authEnv = finalAuth.env;
          authArgs = finalAuth.args;
        }

        if (lease && !account.isCurrent(lease)) {
          throw new AccountChangedError("account changed before deepen step");
        }

        const handle = spawnStep(
          [
            "-C",
            dir,
            ...authArgs,
            "fetch",
            "--progress",
            depth,
            fetchTarget,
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
          authEnv ? { env: authEnv } : undefined,
        );
        job.child = handle;
        const done = await handle.done;
        job.child = null;
        if (done.status !== 0 || done.signal !== null) return { ...done, after: null };
        // Read (and REWRITE, in `ungraft`'s case) the clone's graph while this
        // lane is still held. Outside it, a foreground `--depth` fetch admitted
        // the instant this step ended would be rewriting the very `shallow` file
        // these three read — and `ungraft`'s own write would then race git's
        // `shallow.lock` and fail the job over a bookkeeping tidy-up.
        await ungraft(dir);
        return {
          ...done,
          after: {
            commitsLocal: await commitsLocalOf(dir),
            shallow: await isShallow(dir),
            roots: await rootsOf(dir),
          },
        };
      },
    );
    job.child = null;
    // The step changed both the size and possibly the shallow state.
    invalidateReads(dir);
    return { ...result, ms: now() - startedAt };
  };

  const fail = (dir: string, job: Job, failure: DeepenFailure, stderr: string): void => {
    job.state = "failed";
    job.failure = failure;
    job.error = failureMessage(failure, stderr);
    job.progress = null;
    job.updatedAt = stamp();
    notifyTransition(dir);
  };

  /**
   * Every place the job KNOWS the clone's state just changed drops the cached
   * read (see `readsFor`). Without that, a completed job could be re-derived
   * from a read taken seconds earlier and report `shallow` again — a flicker in
   * the UI, and a poll that never observes completion.
   */
  const finish = async (dir: string, job: Job): Promise<void> => {
    job.state = "full";
    job.progress = null;
    job.finishing = false;
    invalidateReads(dir);
    job.error = null;
    job.failure = null;
    job.updatedAt = stamp();
    notifyTransition(dir);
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
    for (const listener of completeListeners) {
      try {
        listener(dir);
      } catch (error) {
        console.error(
          `purr: onComplete listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  const loop = async (dir: string, job: Job, token: object): Promise<void> => {
    // One call for both the progress denominator and the consent gate's size.
    const scale = await (options.commitsTotal
      ? options
          .commitsTotal(job.repo)
          .then((commits) => ({ commits, bytes: null as number | null }))
          .catch(() => ({ commits: null, bytes: null }))
      : scaleOf(job).catch(() => ({ commits: null, bytes: null })));
    // `stopAll` (or a newer `ensure`) between the await above and here.
    if (job.owner !== token) return;
    const commitsTotal = scale.commits;
    job.remoteBytes = scale.bytes;
    if (job.progress) job.progress.commitsTotal = commitsTotal;
    let step = FIRST_STEP;
    let attempt = 0;
    let steps = 0;
    let roots = await rootsOf(dir);
    const escalateAfter = options.maxSteps ?? MAX_DEEPEN_STEPS;
    // Becomes `--unshallow` once stepping stops paying — see MAX_DEEPEN_STEPS.
    let depth = `--deepen=${step}`;
    while (!job.stopped && job.owner === token && (await isShallow(dir))) {
      if (job.progress) {
        job.progress.step += 1;
        job.progress.phase = "counting";
        job.progress.objectsDone = 0;
        job.progress.objectsTotal = 0;
      }
      const result = await runStep(dir, job, depth, token);
      // Every mutation below writes to a job record SHARED with any newer
      // loop, so one that has lost the claim must return without touching it: a
      // Retry that arrived while this step was queued on the fetch lane owns
      // the job now, and this loop's "cancelled" bookkeeping would otherwise
      // report that live job as stopped.
      if (job.owner !== token) return;
      if (job.stopped) break;
      // A step ended by a signal was cancelled, not broken: the clone is
      // still a valid shallow clone, so the job simply stops here.
      if (result.signal !== null) {
        job.state = "shallow";
        job.progress = null;
        job.updatedAt = stamp();
        invalidateReads(dir);
        notifyTransition(dir);
        return;
      }
      if (result.status !== 0) {
        const failure = classifyStepFailure(result.stderr);
        const schedule = RETRY_SCHEDULE[failure];
        const delay = schedule[attempt];
        if (delay === undefined) return fail(dir, job, failure, result.stderr);
        attempt += 1;
        job.updatedAt = stamp();
        await sleep(delay);
        continue;
      }
      attempt = 0;
      steps += 1;
      // A HARD bound on how many fetches one job may run, independent of the
      // escalation rule below: whatever that rule decides, a correct job is
      // `escalateAfter` steps plus one finishing fetch, and one that somehow
      // keeps stepping must end as a bounded failure rather than deepen against
      // the network forever. Unreachable while the rule below holds — which is
      // exactly why it is here, since the failure mode it guards is a loop that
      // never returns and a test run that never ends.
      if (steps > MAX_DEEPEN_STEPS + 1) {
        return fail(
          dir,
          job,
          "unknown",
          `the history download stopped making progress after ${steps} fetches`,
        );
      }
      // `after` is the snapshot the step took under the fetch lane (see
      // `runStep`): the ungraft, the commit count and the root set all read a
      // clone no foreground fetch could be mutating underneath them.
      const after = result.after;
      if (after === null) break;
      if (job.progress) {
        job.progress.commitsLocal = after.commitsLocal;
        job.progress.percent = jobPercent(after.commitsLocal, commitsTotal);
        job.progress.phase = "between-steps";
      }
      job.updatedAt = stamp();
      notifyTransition(dir);
      if (!after.shallow) break;

      // Progress is measured in SHALLOW ROOTS removed, not in commits arrived:
      // the roots are what makes blame and history annotated, and a step can
      // bring plenty of commits while leaving every root exactly where it was.
      const remaining = after.roots;
      const shrank = [...roots].some((oid) => !remaining.has(oid));
      roots = remaining;

      // The finishing fetch already ran and the clone is STILL shallow: those
      // roots are reachable only from refs this repo no longer publishes, and
      // nothing purr can fetch will resolve them. The review itself is
      // unaffected — the PR's own commits were verified present when it was
      // fetched — so this is a failed DOWNLOAD, not a broken session.
      if (depth === UNSHALLOW) {
        return fail(
          dir,
          job,
          "unknown",
          `${remaining.size} shallow root(s) remain after an unshallow fetch — they are reachable only from refs this repo no longer publishes`,
        );
      }
      if (!shrank || steps >= escalateAfter) {
        // The finishing fetch is one negotiation for ALL the remaining
        // history. On a large repo that is gigabytes; nobody asked for it, and
        // until now there was no estimate in front of them and no way to stop
        // it. Stop and offer it instead, with the size named.
        const cap = autoMaxBytes();
        const remoteBytes = scale.bytes;
        const tooBig = !job.consented && !isEager() && remoteBytes !== null && remoteBytes > cap;
        if (tooBig) {
          job.state = "large";
          job.progress = null;
          job.finishing = false;
          job.error = `Downloading the rest of this repo's history needs about ${formatApproxMb(remoteBytes)} — more than purr downloads on its own.`;
          job.updatedAt = stamp();
          // Remembered past a later `cancel`, which re-derives `shallow` from
          // the clone: the next automatic trigger must decline without paying
          // for a step and a `repositoryScale` call to rediscover this.
          job.largeSeen = true;
          notifyTransition(dir);
          return;
        }
        depth = UNSHALLOW;
        job.finishing = true;
        // No more steps to measure against, so the whole-job estimate stops
        // meaning anything: the UI drops the number rather than pinning it at
        // 99 for what can be the longest part of the download.
        if (job.progress) job.progress.percent = null;
        continue;
      }
      step = nextStep(step, result.ms);
      depth = `--deepen=${step}`;
    }
    if (job.owner !== token) return;
    if (job.stopped) {
      job.state = "shallow";
      job.progress = null;
      job.updatedAt = stamp();
      notifyTransition(dir);
      return;
    }
    await finish(dir, job);
  };

  const observedState = async (dir: string): Promise<CloneHistoryState> =>
    (await isShallow(dir)) ? "shallow" : "full";

  /**
   * The clone's job record, created on first sight. Created synchronously, so
   * two callers never make two records and a caller can note its owner before
   * anything awaits; its first state is read after (`ready`).
   */
  const jobFor = (dir: string, repo: string): Job => {
    const existing = jobs.get(dir);
    if (existing) {
      existing.repo = repo;
      return existing;
    }
    const job: Job = {
      repo,
      state: "shallow",
      progress: null,
      error: null,
      failure: null,
      updatedAt: null,
      running: false,
      starting: 0,
      child: null,
      stopped: false,
      owner: {},
      ready: Promise.resolve(),
      remoteBytes: null,
      finishing: false,
      consented: false,
      largeSeen: false,
      github: options.github,
    };
    jobs.set(dir, job);
    job.ready = observedState(dir).then(
      (observed) => {
        if (!job.running && job.state === "shallow") job.state = observed;
      },
      (error: unknown) => {
        // A record whose first read failed is not kept: the next caller reads again.
        if (jobs.get(dir) === job) jobs.delete(dir);
        throw error;
      },
    );
    return job;
  };

  /**
   * Ends a running job whose claim was just taken from it: its step is killed and the clone
   * stays a valid shallow clone, resumable by the next `ensure`.
   */
  const stopJob = (dir: string, job: Job): void => {
    job.stopped = true;
    killStep(job.child);
    job.child = null;
    job.state = "shallow";
    job.progress = null;
    job.running = false;
    invalidateReads(dir);
    notifyTransition(dir);
  };

  /** `ensure`, for a job counted as starting while this runs. */
  const start = async (
    dir: string,
    job: Job,
    ensureOptions: EnsureOptions | undefined,
  ): Promise<ClonePayload> => {
    // Noted before anything awaits: a cancel, a stop or another start while
    // this one reads means this one must not start.
    const seen = job.owner;
    await job.ready;
    const consented = ensureOptions?.consented === true;
    const canReplaceSignedOut =
      consented &&
      ensureOptions?.github !== undefined &&
      job.github.account.state().kind === "signed-out" &&
      ensureOptions.github.account.state().kind !== "signed-out";
    if (job.running && !canReplaceSignedOut) {
      // An explicit Download now that lands on an ALREADY-RUNNING automatic
      // job is consent for the finishing fetch this job has not reached yet.
      // Dropped, that click did nothing at all: the job ran on to the size
      // gate and stopped `large` again, and the only way out was to Stop it
      // and ask twice.
      if (consented) job.consented = true;
      return payloadOf(dir, job);
    }
    if (job.running && canReplaceSignedOut) {
      // The running job is stuck waiting on a signed-out account: drop its
      // claim so the caller's signed-in client takes over below.
      job.stopped = true;
      job.running = false;
      job.owner = {};
    }
    const shallowNow = exists(dir) && (await isShallow(dir));
    // Read before the claim, so the job opens with the commits already local.
    const commitsLocal = shallowNow ? await commitsLocalOf(dir) : 0;
    // Re-checked after the reads: a concurrent `ensure` may have started the
    // job meanwhile, and nothing below awaits until this one claims it.
    if (job.running) {
      if (consented) job.consented = true;
      return payloadOf(dir, job);
    }
    if (!canReplaceSignedOut && job.owner !== seen) return payloadOf(dir, job);
    if (!shallowNow) {
      job.state = exists(dir) ? "full" : await observedState(dir);
      return payloadOf(dir, job);
    }
    // An automatic trigger must not restart a job the size gate already
    // stopped — that is what `large` MEANS. Only an explicit request does.
    // `largeSeen` rather than the state alone, because a `cancel` in between
    // legitimately re-derived `shallow` from the clone.
    if ((job.state === "large" || job.largeSeen) && !consented) {
      job.state = "large";
      return payloadOf(dir, job);
    }
    job.state = "deepening";
    job.stopped = false;
    job.error = null;
    job.failure = null;
    job.finishing = false;
    job.consented = consented;
    job.github = ensureOptions?.github ?? options.github;
    job.running = true;
    // Claiming the job is what makes this loop the live one: any older loop
    // still unwinding no longer holds the token and declines to act.
    const token = {};
    job.owner = token;
    job.progress = {
      phase: "counting",
      percent: null,
      commitsLocal,
      commitsTotal: null,
      objectsDone: 0,
      objectsTotal: 0,
      bytesReceived: 0,
      step: 0,
      startedAt: stamp(),
    };
    notifyTransition(dir);
    void loop(dir, job, token)
      .catch((error: unknown) => {
        // The loop's own failures are classified inside it; anything that
        // escapes is a purr bug and must not become an unhandled rejection.
        if (job.owner !== token) return;
        fail(dir, job, "unknown", error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        // A newer loop owns the job now; leaving `running` alone is what keeps
        // a stale unwind from reporting a live job as finished.
        if (job.owner === token) job.running = false;
      });
    return payloadOf(dir, job);
  };

  const record = async (dir: string, repo: string): Promise<Job> => {
    const job = jobFor(dir, repo);
    await job.ready;
    return job;
  };

  return {
    state: async (dir, repo) => {
      const job = await record(dir, repo);
      // A job that is not running re-derives its answer from the clone —
      // another process (or another purr) may have deepened it, and
      // `is-shallow-repository` is the single source of truth. Through the
      // short-lived read cache, because this is the 1 Hz poll's route and the
      // answer cannot change faster than a step boundary. `large` is a decision
      // this process made, not an observation, so it survives a re-derive.
      if (!job.running && job.state !== "failed" && job.state !== "large") {
        const { shallow } = await readsFor(dir);
        // A job started (or a decision made) while the read ran is the live
        // answer: the state is re-read, not narrowed from before the await.
        const settled = currentState(job);
        if (!job.running && settled !== "failed" && settled !== "large") {
          job.state = shallow ? "shallow" : "full";
        }
      }
      return payloadOf(dir, job);
    },

    ensure: async (dir, repo, ensureOptions) => {
      const job = jobFor(dir, repo);
      job.starting += 1;
      try {
        return await start(dir, job, ensureOptions);
      } finally {
        job.starting -= 1;
        // Nothing runs after all: a listing made meanwhile has the clone as in use.
        if (job.starting === 0 && !job.running) notifyTransition(dir);
      }
    },

    cancel: async (dir, repo) => {
      const job = jobFor(dir, repo);
      // At once, before anything awaits: the running loop, a step still queued
      // on the lane and a start still reading all decline from here on.
      job.owner = {};
      await job.ready;
      if (!job.running) return payloadOf(dir, job);
      job.stopped = true;
      killStep(job.child);
      job.child = null;
      job.running = false;
      job.finishing = false;
      job.progress = null;
      // `shallow`, never `failed`: every completed step's pack is committed, so
      // the clone is valid at whatever depth it reached and the next Download
      // now resumes from there. Unless the size gate had already stopped this
      // clone once — then `large` is still the true answer for what purr will do
      // UNPROMPTED, and re-deriving `shallow` here made the next automatic
      // trigger spend a step to rediscover it.
      invalidateReads(dir);
      const observed = await observedState(dir);
      // A new `ensure` may have claimed the job during the read: it owns the state.
      if (!job.running) job.state = observed === "shallow" && job.largeSeen ? "large" : observed;
      job.updatedAt = stamp();
      notifyTransition(dir);
      return payloadOf(dir, job);
    },

    activeDirs: () =>
      new Set([...jobs].filter(([, job]) => job.running || job.starting > 0).map(([dir]) => dir)),

    finishing: (dir) => {
      const job = jobs.get(dir);
      // Read straight off the record: no fs access, no read cache, no `record()`
      // side effect — a foreground fetch consults this from inside the fetch
      // queue's wait, possibly many times, for a clone that may have no job at
      // all.
      return job !== undefined && job.running && job.finishing;
    },

    release: (github) => {
      for (const [dir, job] of jobs) {
        if (job.github !== github) continue;
        job.github = options.github;
        // A loop still waiting on the removed account no longer holds the claim: if it ever
        // wakes, it declines.
        job.owner = {};
        if (!job.running) continue;
        stopJob(dir, job);
      }
    },

    stopAll: () => {
      reads.clear();
      for (const [dir, job] of jobs) {
        // Every job, running or not: a start still reading declines too, and a
        // step still queued on the fetch lane checks this before spawning.
        job.owner = {};
        if (!job.running) continue;
        stopJob(dir, job);
      }
    },

    onComplete: (listener) => {
      completeListeners.add(listener);
      return () => {
        completeListeners.delete(listener);
      };
    },
  };
};
