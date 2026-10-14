import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { endInput } from "./childInput.ts";

const execFileAsync = promisify(execFile);

/** Runs `gh <args>` and collects its output — rejecting exactly like execFile. */
export type GhTransport = (
  args: string[],
  options?: { input?: string; maxBuffer?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Executes `gh` as a child process using Node's `execFile`.
 * Carries `maxBuffer` only when the caller provided one.
 */
export const processGhTransport: GhTransport = (args, options) => {
  const execOptions: { maxBuffer?: number; signal?: AbortSignal } = {};
  if (options?.maxBuffer !== undefined) {
    execOptions.maxBuffer = options.maxBuffer;
  }
  if (options?.signal !== undefined) {
    execOptions.signal = options.signal;
  }
  const pending = execFileAsync("gh", args, execOptions);
  if (options?.input !== undefined) {
    endInput(pending.child.stdin, options.input);
  }
  return pending;
};
