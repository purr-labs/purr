import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export const LOCK_WAIT_MS = 20_000;
export const LOCK_ORPHAN_MS = 600_000;
const LOCK_POLL_MS = 50;

export class CredentialLockBusyError extends Error {
  constructor(message = "Credential lock is busy") {
    super(message);
    this.name = "CredentialLockBusyError";
  }
}

export interface AcquireFileLockOptions {
  waitMs?: number;
  orphanMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
}

const isErrorWithCode = (err: unknown, code: string): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === code;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const defaultIsAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (isErrorWithCode(err, "EPERM")) {
      return true;
    }
    return false;
  }
};

const writeLockFile = async (path: string): Promise<boolean> => {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (err: unknown) {
    if (isErrorWithCode(err, "EEXIST")) {
      return false;
    }
    throw err;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
  } catch (err: unknown) {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw err;
  }
  await handle.close();
  return true;
};

const isHolderDead = async (
  path: string,
  orphanMs: number,
  isAlive: (pid: number) => boolean,
): Promise<string | null> => {
  let st;
  let raw: string;
  try {
    [st, raw] = await Promise.all([stat(path), readFile(path, "utf8")]);
  } catch (err: unknown) {
    if (isErrorWithCode(err, "ENOENT")) {
      return null;
    }
    throw err;
  }

  if (Date.now() - st.mtimeMs > orphanMs) {
    return raw;
  }

  if (!raw.trim()) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("pid" in parsed) ||
    typeof parsed.pid !== "number" ||
    !Number.isInteger(parsed.pid)
  ) {
    return null;
  }

  return isAlive(parsed.pid) ? null : raw;
};

const makeRelease = (path: string): (() => Promise<void>) => {
  let released = false;
  return async (): Promise<void> => {
    if (released) return;
    released = true;
    try {
      const raw = await readFile(path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "pid" in parsed &&
        parsed.pid === process.pid
      ) {
        await unlink(path);
      }
    } catch {
      // best-effort
    }
  };
};

export const acquireFileLock = async (
  path: string,
  opts?: AcquireFileLockOptions,
): Promise<() => Promise<void>> => {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS;
  const orphanMs = opts?.orphanMs ?? LOCK_ORPHAN_MS;
  const sleep = opts?.sleep ?? defaultSleep;
  const isAlive = opts?.isAlive ?? defaultIsAlive;

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const startedAt = Date.now();
  let sleptMs = 0;

  for (;;) {
    if (await writeLockFile(path)) {
      return makeRelease(path);
    }

    const judgedRaw = await isHolderDead(path, orphanMs, isAlive);
    if (judgedRaw !== null) {
      const stalePath = `${path}.stale-${process.pid}`;
      let renamed = false;
      try {
        await rename(path, stalePath);
        renamed = true;
      } catch (err: unknown) {
        if (!isErrorWithCode(err, "ENOENT")) {
          throw err;
        }
      }
      if (renamed) {
        try {
          const staleRaw = await readFile(stalePath, "utf8").catch(() => null);
          if (staleRaw !== judgedRaw) {
            await link(stalePath, path).catch((err: unknown) => {
              if (!isErrorWithCode(err, "EEXIST")) {
                throw err;
              }
            });
          } else if (await writeLockFile(path)) {
            return makeRelease(path);
          }
        } finally {
          await unlink(stalePath).catch(() => {});
        }
      }
    }

    if (sleptMs >= waitMs || Date.now() - startedAt >= waitMs) {
      throw new CredentialLockBusyError();
    }

    await sleep(LOCK_POLL_MS);
    sleptMs += LOCK_POLL_MS;
  }
};
