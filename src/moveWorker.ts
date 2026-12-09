import { parentPort } from "node:worker_threads";
import { correspond } from "@purr/symbols";
import * as git from "./git.ts";
import { COMPARE_OPTIONS, COMPARE_PINS, PATCH_OPTIONS, PATCH_PINS } from "./gitPins.ts";
import { matchesBuiltinPattern } from "./generated.ts";
import { MAX_HIGHLIGHT_CHARS } from "./highlight/policy.ts";
import { detectMoves, MAX_SKIPPED_PATHS, PHASE_A_OPTIONS, PHASE_B_OPTIONS } from "./movedCode.ts";
import type { MoveDetectionOptions, MoveProgressCallback } from "./movedCode.ts";
import {
  isEligibleSymbolMoveCandidate,
  resolveFileOutlines,
  type FileOutlinePair,
  type MoveOutlinesMap,
} from "./symbolMoves.ts";
import type { BlobOutline, CodeMove, DiffFile, WhitespaceMode } from "@purr/api-types";
import {
  byDiffPath,
  crossingRenames,
  hiddenWhitespacePlan,
  whitespaceSignificant,
} from "./whitespace.ts";

export {
  DETECTOR_VERSION,
  DETECTOR_SOURCE_HASH,
  PHASE_A_OPTIONS,
  PHASE_B_OPTIONS,
} from "./movedCode.ts";

const REPO_MISSING_PATTERN = /fatal: cannot change to ['"][^'"]*['"]: No such file or directory/;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface MoveWorkerDetectRequest {
  id: number;
  type: "detect";
  repoDir: string;
  baseRev: string;
  headRev: string;
  whitespaceMode?: WhitespaceMode;
  options?: MoveDetectionOptions & {
    maxFiles?: number;
    cpuBurnMs?: number;
  };
  outlines?: MoveOutlinesMap;
}

export interface MoveWorkerSuccessResponse {
  id: number;
  ok: true;
  result: {
    moves: CodeMove[];
    curtailed: boolean;
    skippedFiles: number;
    skippedPaths: string[];
  };
}

export interface MoveWorkerErrorResponse {
  id: number;
  ok: false;
  error: string;
  isRepoMissing?: boolean;
}

export interface MoveWorkerProgressMessage {
  id: number;
  type: "progress";
  pass: 1 | 2 | 3;
  moves: CodeMove[];
}

export type MoveWorkerResponse =
  | MoveWorkerSuccessResponse
  | MoveWorkerErrorResponse
  | MoveWorkerProgressMessage;

export const MAX_CANDIDATE_BLOB_TOTAL_BYTES = 16 * 1024 * 1024;
const CAT_FILE_BATCH_OBJECT_HEADER = /^[0-9a-f]{40,} (\S+) (\d+)$/;

/**
 * Parses `git cat-file --batch` stdout buffer into per-query line arrays.
 * Skips blobs exceeding `maxBlobBytes` or the cumulative `maxTotalBytes` cap,
 * and handles single-line status headers (`"missing"`, `"ambiguous"`, `"excluded"`)
 * per entry without dropping subsequent entries.
 */
export const parseCatFileBatchOutput = (
  stdout: Buffer,
  queries: ReadonlyArray<{ key: string }>,
  options?: { maxBlobBytes?: number; maxTotalBytes?: number },
): Map<string, string[]> => {
  const maxBlobBytes = options?.maxBlobBytes ?? MAX_HIGHLIGHT_CHARS;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_CANDIDATE_BLOB_TOTAL_BYTES;
  const loadedLines = new Map<string, string[]>();
  let offset = 0;
  let totalBytes = 0;

  for (const q of queries) {
    const headerEnd = stdout.indexOf(10, offset);
    if (headerEnd === -1) break;
    const header = stdout.toString("utf8", offset, headerEnd).replace(/\r$/, "");
    offset = headerEnd + 1;

    const match = CAT_FILE_BATCH_OBJECT_HEADER.exec(header);
    if (!match) {
      continue;
    }

    const objType = match[1]!;
    const byteLen = Number.parseInt(match[2]!, 10);
    if (!Number.isFinite(byteLen) || byteLen < 0 || offset + byteLen > stdout.length) {
      break;
    }

    const nextOffset = offset + byteLen + 1;
    if (objType === "blob" && byteLen <= maxBlobBytes && totalBytes + byteLen <= maxTotalBytes) {
      const content = stdout.toString("utf8", offset, offset + byteLen);
      loadedLines.set(q.key, git.blobLineArray(content));
      totalBytes += byteLen;
    }
    offset = nextOffset;
  }

  return loadedLines;
};

/**
 * Loads full blob line arrays in a single `git cat-file --batch` call for
 * changed files that have unmatched LEFT or RIGHT candidate symbols.
 */
export const loadCandidateBlobLines = async (
  repoDir: string,
  baseRev: string,
  headRev: string,
  files: readonly DiffFile[],
  outlines: MoveOutlinesMap | undefined,
  options?: {
    timeoutMs?: number;
    maxBlobBytes?: number;
    maxTotalBytes?: number;
    gitRaw?: typeof git.gitRaw;
  },
): Promise<MoveOutlinesMap | undefined> => {
  if (!outlines) return undefined;

  const queries: Array<{ key: string; spec: string }> = [];
  const seenKeys = new Set<string>();
  const fileEntries: Array<{
    pathKey: string;
    oldOutline: BlobOutline | null;
    newOutline: BlobOutline | null;
    oldLines: readonly string[] | null;
    newLines: readonly string[] | null;
    oldQueryKey?: string;
    newQueryKey?: string;
  }> = [];

  for (const file of files) {
    const { oldOutline, newOutline, oldLines, newLines } = resolveFileOutlines(file, outlines);
    if (!oldOutline && !newOutline) continue;

    const corr = correspond(oldOutline, newOutline);
    const oldPath = file.oldPath ?? file.path;
    const newPath = file.path ?? file.oldPath;
    const pathKey = newPath ?? oldPath;
    if (!pathKey) continue;

    let oldQueryKey: string | undefined;
    if (
      !oldLines &&
      corr.removed.some((item) => isEligibleSymbolMoveCandidate(item.symbol)) &&
      oldPath
    ) {
      const spec = `${baseRev}:${oldPath}`;
      if (!spec.includes("\n") && !spec.includes("\r")) {
        oldQueryKey = `old:${oldPath}`;
        if (!seenKeys.has(oldQueryKey)) {
          seenKeys.add(oldQueryKey);
          queries.push({ key: oldQueryKey, spec });
        }
      }
    }

    let newQueryKey: string | undefined;
    if (
      !newLines &&
      corr.added.some((item) => isEligibleSymbolMoveCandidate(item.symbol)) &&
      newPath
    ) {
      const spec = `${headRev}:${newPath}`;
      if (!spec.includes("\n") && !spec.includes("\r")) {
        newQueryKey = `new:${newPath}`;
        if (!seenKeys.has(newQueryKey)) {
          seenKeys.add(newQueryKey);
          queries.push({ key: newQueryKey, spec });
        }
      }
    }

    fileEntries.push({
      pathKey,
      oldOutline,
      newOutline,
      oldLines,
      newLines,
      oldQueryKey,
      newQueryKey,
    });
  }

  if (queries.length === 0) return outlines;

  let loadedLines = new Map<string, string[]>();
  const input = `${queries.map((q) => q.spec).join("\n")}\n`;
  const timeoutMs = Math.max(1, options?.timeoutMs ?? 10_000);
  const runGitRaw = options?.gitRaw ?? git.gitRaw;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const { status, stdout, stderr } = await runGitRaw(["-C", repoDir, "cat-file", "--batch"], {
      input,
      signal,
    });
    // A timed-out read or process failure cannot be distinguished from a complete one
    // by the moves it produces, so it must reject: the worker reports the failure and
    // MoveService caches nothing rather than storing an incomplete result as complete.
    if (signal.aborted) {
      throw new Error(`git cat-file timed out after ${timeoutMs}ms`);
    }
    if (status !== 0) {
      const errDetail = stderr?.trim() ? `: ${stderr.trim()}` : "";
      throw new Error(`git cat-file failed with status ${status}${errDetail}`);
    }
    loadedLines = parseCatFileBatchOutput(stdout, queries, {
      maxBlobBytes: options?.maxBlobBytes,
      maxTotalBytes: options?.maxTotalBytes,
    });
  } catch (error) {
    if (signal.aborted) {
      throw new Error(`git cat-file timed out after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  }

  const enriched = new Map<string, FileOutlinePair>();
  for (const entry of fileEntries) {
    enriched.set(entry.pathKey, {
      oldOutline: entry.oldOutline,
      newOutline: entry.newOutline,
      oldLines:
        entry.oldLines ?? (entry.oldQueryKey ? (loadedLines.get(entry.oldQueryKey) ?? null) : null),
      newLines:
        entry.newLines ?? (entry.newQueryKey ? (loadedLines.get(entry.newQueryKey) ?? null) : null),
    });
  }
  return enriched;
};

/**
 * Worker thread execution for moved code detection.
 * Keeps expensive Git collection and CPU-intensive candidate matching
 * completely off the main HTTP event loop.
 *
 * Uses checked execFile collection with canonical flags (--no-ext-diff, --no-textconv)
 * and bounded buffer/timeout so Git failures throw rather than silently producing zero moves.
 */
const BASE_DIFF_OPTIONS = [
  "diff",
  "--unified=3",
  "-M",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  ...COMPARE_OPTIONS,
  ...PATCH_OPTIONS,
] as const;

const collectDiffFiles = async (
  req: MoveWorkerDetectRequest,
  timeoutMs: number,
): Promise<DiffFile[]> => {
  const execOpts = {
    maxBuffer: MAX_BUFFER,
    timeout: timeoutMs,
    env: git.gitEnv(),
    encoding: "utf8" as const,
  };

  const runDiff = async (
    extraFlags: readonly string[],
    paths?: readonly string[],
    pathspecs?: readonly string[],
  ): Promise<DiffFile[]> => {
    const argv = git.gitArgv({
      pins: [...COMPARE_PINS, ...PATCH_PINS],
      options: [...BASE_DIFF_OPTIONS, ...extraFlags],
      revs: [req.baseRev, req.headRev],
      paths,
      pathspecs,
    });
    const { stdout } = await git.execGit(["-C", req.repoDir, ...argv], execOpts);
    return git.parseDiff(stdout);
  };

  if (req.whitespaceMode !== "hidden") {
    return runDiff([]);
  }

  const nameArgv = git.gitArgv({
    pins: COMPARE_PINS,
    options: [
      "diff",
      "--name-status",
      "-z",
      "-M",
      "--no-ext-diff",
      "--no-textconv",
      ...COMPARE_OPTIONS,
    ],
    revs: [req.baseRev, req.headRev],
  });
  const { stdout: nameStdout } = await git.execGit(["-C", req.repoDir, ...nameArgv], execOpts);
  const changed = git.parseNameStatus(nameStdout);
  if (changed.length === 0) {
    return [];
  }

  let hasSignificant = false;
  let hasOther = false;
  for (const file of changed) {
    const isSig =
      whitespaceSignificant(file.path) ||
      Boolean(file.oldPath && whitespaceSignificant(file.oldPath));
    if (isSig) hasSignificant = true;
    else hasOther = true;
  }

  if (!hasSignificant) {
    return runDiff(["-w"]);
  }
  if (!hasOther) {
    return runDiff(["--ignore-space-at-eol"]);
  }

  const plan = hiddenWhitespacePlan(crossingRenames(changed));
  const [hidden, kept] = await Promise.all([
    runDiff(["-w"], undefined, plan.hiddenPathspecs),
    runDiff(["--ignore-space-at-eol"], plan.keptPaths, plan.keptPathspecs),
  ]);
  return [...hidden, ...kept].toSorted(byDiffPath);
};

const handleDetect = async (req: MoveWorkerDetectRequest): Promise<void> => {
  if (!req || req.type !== "detect") return;

  try {
    const timeoutMs = Math.max(req.options?.maxTimeMs ?? PHASE_B_OPTIONS.maxTimeMs, 15_000);

    // 1. Checked Git diff collection in worker thread with timeout & bounded buffer
    let files = await collectDiffFiles(req, timeoutMs);

    // 3. Enforce bounded input limits, submodule skips, generated skips, and binary skips
    let skippedFiles = 0;
    const skippedPaths: string[] = [];
    let limited = false;

    const maxFiles = req.options?.maxFiles ?? PHASE_B_OPTIONS.maxFiles;
    if (files.length > maxFiles) {
      const excess = files.slice(maxFiles);
      skippedFiles += excess.length;
      for (const f of excess) {
        const p = f.path ?? f.oldPath ?? "";
        if (skippedPaths.length < MAX_SKIPPED_PATHS && p) {
          skippedPaths.push(p);
        }
      }
      files = files.slice(0, maxFiles);
      limited = true;
    }

    const maxDiffLinesPerFile =
      req.options?.maxDiffLinesPerFile ?? PHASE_B_OPTIONS.maxDiffLinesPerFile;
    const eligibleFiles: DiffFile[] = [];

    for (const file of files) {
      const filePath = file.path ?? file.oldPath ?? "";

      // Skip binary files
      if (file.binary) {
        continue;
      }

      // Skip submodules (modified subproject commits have no diff hunks)
      if (file.status === "modified" && file.hunks.length === 0) {
        continue;
      }

      // Skip generated files
      if (filePath && matchesBuiltinPattern(filePath)) {
        continue;
      }

      const totalHunkLines = file.hunks.reduce((acc, h) => acc + h.lines.length, 0);
      if (totalHunkLines > maxDiffLinesPerFile) {
        skippedFiles++;
        limited = true;
        if (skippedPaths.length < MAX_SKIPPED_PATHS && filePath) {
          skippedPaths.push(filePath);
        }
        continue;
      }
      eligibleFiles.push(file);
    }

    // 4. Run pure detector
    // If artificial CPU work is requested (e.g. testing uninterruptible phase B detection),
    // burn CPU synchronously in a busy loop that cannot be yielded.
    if (typeof req.options?.cpuBurnMs === "number" && req.options.cpuBurnMs > 0) {
      const burnStart = Date.now();
      while (Date.now() - burnStart < req.options.cpuBurnMs) {
        // Synchronous uninterruptible CPU loop simulating heavy detectMoves
      }
    }

    const isPhaseB =
      (req.options?.maxTimeMs ?? 0) > PHASE_A_OPTIONS.maxTimeMs ||
      (req.options?.maxCandidates ?? 0) > PHASE_A_OPTIONS.maxCandidates;

    const onProgress: MoveProgressCallback | undefined = isPhaseB
      ? (progress) => {
          const progressMessage: MoveWorkerProgressMessage = {
            id: req.id,
            type: "progress",
            pass: progress.pass,
            moves: progress.moves,
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
          parentPort?.postMessage(progressMessage);
        }
      : undefined;

    const outlinesWithBlobs = await loadCandidateBlobLines(
      req.repoDir,
      req.baseRev,
      req.headRev,
      eligibleFiles,
      req.outlines,
      { timeoutMs },
    );

    const detection = detectMoves(eligibleFiles, req.options, onProgress, outlinesWithBlobs);

    for (const p of detection.skippedPaths) {
      if (skippedPaths.length < MAX_SKIPPED_PATHS && !skippedPaths.includes(p)) {
        skippedPaths.push(p);
      }
    }

    const response: MoveWorkerSuccessResponse = {
      id: req.id,
      ok: true,
      result: {
        moves: detection.moves,
        curtailed: limited || detection.curtailed,
        skippedFiles: skippedFiles + detection.skippedFiles,
        skippedPaths,
      },
    };

    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    parentPort?.postMessage(response);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : JSON.stringify(error);

    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr
        : "";

    const isRepoMissing =
      REPO_MISSING_PATTERN.test(stderr) ||
      REPO_MISSING_PATTERN.test(message) ||
      error instanceof git.RepoMissingError;

    const response: MoveWorkerErrorResponse = {
      id: req.id,
      ok: false,
      error: stderr.trim() || message,
      isRepoMissing,
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    parentPort?.postMessage(response);
  }
};

parentPort?.on("message", (req: MoveWorkerDetectRequest) => {
  void handleDetect(req);
});
