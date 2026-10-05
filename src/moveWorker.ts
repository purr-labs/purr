import { parentPort } from "node:worker_threads";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as git from "./git.ts";
import { matchesBuiltinPattern } from "./generated.ts";
import { detectMoves, MAX_SKIPPED_PATHS, PHASE_A_OPTIONS, PHASE_B_OPTIONS } from "./movedCode.ts";
import type { MoveDetectionOptions, MoveProgressCallback } from "./movedCode.ts";
import type { CodeMove, DiffFile } from "@purr/api-types";

export {
  DETECTOR_VERSION,
  DETECTOR_SOURCE_HASH,
  PHASE_A_OPTIONS,
  PHASE_B_OPTIONS,
} from "./movedCode.ts";

const execFileAsync = promisify(execFile);
const REPO_MISSING_PATTERN = /fatal: cannot change to ['"][^'"]*['"]: No such file or directory/;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface MoveWorkerDetectRequest {
  id: number;
  type: "detect";
  repoDir: string;
  baseRev: string;
  headRev: string;
  options?: MoveDetectionOptions & {
    maxFiles?: number;
    cpuBurnMs?: number;
  };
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

/**
 * Worker thread execution for moved code detection.
 * Keeps expensive Git collection and CPU-intensive candidate matching
 * completely off the main HTTP event loop.
 *
 * Uses checked execFile collection with canonical flags (--no-ext-diff, --no-textconv)
 * and bounded buffer/timeout so Git failures throw rather than silently producing zero moves.
 */
const handleDetect = async (req: MoveWorkerDetectRequest): Promise<void> => {
  if (!req || req.type !== "detect") return;

  try {
    const timeoutMs = Math.max(req.options?.maxTimeMs ?? PHASE_B_OPTIONS.maxTimeMs, 15_000);
    const args = [
      "-C",
      req.repoDir,
      "diff",
      "--unified=3",
      "-M",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      req.baseRev,
      req.headRev,
    ];

    // 1. Checked Git diff collection in worker thread with timeout & bounded buffer
    const { stdout } = await execFileAsync("git", args, {
      maxBuffer: MAX_BUFFER,
      timeout: timeoutMs,
      env: git.gitEnv(),
      encoding: "utf8",
    });

    // 2. Parse diff
    let files = git.parseDiff(stdout);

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

    const detection = detectMoves(eligibleFiles, req.options, onProgress);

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
