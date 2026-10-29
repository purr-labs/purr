import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const readGhToken = async (host: string): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", host]);
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
};
