// Runs the release scripts' commands (gh, git), keeping stderr in the error
// so a caller can recognize "HTTP 404".

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** `command` as a function of its arguments that returns its stdout. */
export const runCommand =
  (command: string): ((args: readonly string[]) => Promise<string>) =>
  async (args) => {
    try {
      return (await execFileAsync(command, [...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
    } catch (err: unknown) {
      const stderr =
        typeof err === "object" && err !== null && "stderr" in err ? String(err.stderr) : "";
      throw new Error(
        `${command} ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || String(err)}`,
        { cause: err },
      );
    }
  };
