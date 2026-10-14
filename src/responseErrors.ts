/**
 * Owns how an error is worded in a response, JSON body or NDJSON end record; the
 * raw text goes to the server log through terminalSafeLines.
 */

import { basename } from "node:path";

import { describeGitFailure, GitError, RepoMissingError } from "./git.ts";
import { describeGhFailure, isGhError } from "./github.ts";
import { terminalSafeLines } from "./terminalText.ts";

export const commandNameOf = (err: Record<string, unknown>): string | undefined => {
  const raw =
    (typeof err.cmd === "string" ? err.cmd : "") ||
    (typeof err.command === "string" ? err.command : "") ||
    (typeof err.spawnfile === "string" ? err.spawnfile : "") ||
    (typeof err.file === "string" ? err.file : "");
  if (!raw.trim()) return undefined;
  const first = raw.trim().split(/\s+/)[0];
  if (!first) return undefined;
  const base = first.split(/[/\\]/).pop();
  return base || undefined;
};

const exitStatusOf = (err: Record<string, unknown>): number | undefined => {
  if (typeof err.status === "number") return err.status;
  if (typeof err.code === "number") return err.code;
  return undefined;
};

export const commandExitMessage = (
  cmdName: string | undefined,
  err: Record<string, unknown>,
): string => {
  const code =
    typeof err.code === "string" ? err.code : typeof err.status === "string" ? err.status : "";
  if (code.toUpperCase() === "ENOENT") {
    return cmdName ? `${cmdName} not found` : "command not found";
  }
  if (code) {
    return cmdName ? `${cmdName} exited ${code}` : "command failed";
  }
  const status = exitStatusOf(err);
  if (cmdName && status !== undefined) {
    return `${cmdName} exited ${String(status)}`;
  }
  return "command failed";
};

export const REPO_MISSING_MESSAGE =
  "This PR's local clone is gone — evicted from the cache, or removed by `purr gc` from elsewhere. Reopening it will re-clone automatically.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const isSystemError = (
  error: unknown,
): error is Record<string, unknown> & { syscall: string } =>
  isRecord(error) && typeof error.syscall === "string";

export const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

export interface ResponseError {
  message: string;
  detail?: string;
}

export const responseError = (error: unknown): ResponseError => {
  if (error instanceof RepoMissingError) {
    const raw = error.message;
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    return { message: REPO_MISSING_MESSAGE };
  }
  if (error instanceof GitError) {
    const message =
      error.status !== undefined && error.status !== null
        ? `git exited ${String(error.status)}`
        : "command failed";
    const raw = stringifyStderr(error.stderr);
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    const detail = describeGitFailure(error.stderr);
    return { message, detail };
  }
  if (isGhError(error)) {
    const message = isRecord(error) ? commandExitMessage("gh", error) : "command failed";
    const detail = describeGhFailure(error);
    return { message, detail };
  }
  if (isRecord(error) && "stderr" in error) {
    const cmdName = commandNameOf(error);
    const message = commandExitMessage(cmdName, error);
    const raw =
      stringifyStderr(error.stderr) ||
      (error instanceof Error ? error.message : typeof error === "string" ? error : "");
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    const detail = describeGitFailure(stringifyStderr(error.stderr) ?? "");
    return { message, detail };
  }
  if (isRecord(error) && typeof error.syscall === "string" && error.syscall.startsWith("spawn ")) {
    const name =
      commandNameOf(error) ??
      (typeof error.path === "string" ? basename(error.path) : undefined) ??
      error.syscall.slice(6).trim();
    return { message: commandExitMessage(name, error) };
  }
  if (isSystemError(error)) {
    const raw =
      error instanceof Error
        ? error.message
        : typeof error.message === "string"
          ? error.message
          : "";
    if (raw) console.error("purr: internal error:", terminalSafeLines(raw));
    return { message: "internal error" };
  }
  return {
    message:
      error instanceof Error ? error.message : typeof error === "string" ? error : "internal error",
  };
};

export const responseErrorText = (error: unknown): string => {
  const { message, detail } = responseError(error);
  if (detail && detail !== "command failed") return detail;
  return message;
};
