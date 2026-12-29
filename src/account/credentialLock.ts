import { futimesSync, readFileSync } from "node:fs";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export const LOCK_WAIT_MS = 20_000;
export const LOCK_ORPHAN_MS = 600_000;
const LOCK_POLL_MS = 50;

export class CredentialLockBusyError extends Error {
  constructor(message = "Credential lock is busy") {
    super(message);
    this.name = "CredentialLockBusyError";
  }
}

/**
 * A holder's lock was taken over (it paused past the orphan age) before it published: the
 * publish is refused. Not a `SecretStoreError`: it never latches, and the caller retries.
 */
export class CredentialLockLostError extends Error {
  constructor(message = "Credential lock was taken over by another process") {
    super(message);
    this.name = "CredentialLockLostError";
  }
}

export interface AcquireFileLockOptions {
  waitMs?: number;
  orphanMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
  /** How often a holder refreshes its lock's mtime; default a quarter of the orphan age. */
  heartbeatMs?: number;
  /** Timer seams, so a test can suppress or drive the heartbeat. */
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  now?: () => number;
  /** Test seam: runs in `release` after the token check, before the file identity check. */
  beforeReleaseUnlink?: () => Promise<void> | void;
}

/** A held lock. `stillHeld()` is synchronous so a publish can check it in the same block. */
export interface FileLockHandle {
  release(): Promise<void>;
  stillHeld(): boolean;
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

/**
 * Creates the lock file holding `token`; null when it already exists. The descriptor stays
 * open while the lock is held, so the file's identity (device and inode) cannot be reused by
 * another file until release compares it.
 */
const writeLockFile = async (
  path: string,
  token: string,
  now: number,
): Promise<FileHandle | null> => {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (err: unknown) {
    if (isErrorWithCode(err, "EEXIST")) {
      return null;
    }
    throw err;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: now, token }), "utf8");
  } catch (err: unknown) {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw err;
  }
  return handle;
};

const sameFile = async (held: FileHandle, path: string): Promise<boolean> => {
  const [mine, current] = await Promise.all([
    held.stat({ bigint: true }),
    stat(path, { bigint: true }),
  ]);
  return mine.dev === current.dev && mine.ino === current.ino;
};

const isHolderDead = async (
  path: string,
  orphanMs: number,
  isAlive: (pid: number) => boolean,
  now: number,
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

  if (now - st.mtimeMs > orphanMs) {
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

const tokenIn = (raw: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      "token" in parsed &&
      typeof parsed.token === "string"
      ? parsed.token
      : null;
  } catch {
    return null;
  }
};

/**
 * The holder's side of a lock it created with `token`. The heartbeat refreshes the mtime
 * through the descriptor held since creation, so a successor's file (another inode) is never
 * touched; a running holder therefore never looks orphaned, and only a paused or crashed one
 * is taken over. The timer is `unref()`ed so it never keeps a process alive.
 */
const makeHandle = (
  path: string,
  token: string,
  held: FileHandle,
  opts: {
    heartbeatMs: number;
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
    now: () => number;
    beforeReleaseUnlink?: () => Promise<void> | void;
  },
): FileLockHandle => {
  let released = false;
  const heartbeat = (): void => {
    try {
      const at = new Date(opts.now());
      futimesSync(held.fd, at, at);
    } catch {
      // best-effort: a missed beat only shortens the time before a takeover
    }
  };
  const timer = opts.setInterval(heartbeat, opts.heartbeatMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const { unref } = timer;
    if (typeof unref === "function") unref.call(timer);
  }
  const stillHeld = (): boolean => {
    if (released) return false;
    try {
      return tokenIn(readFileSync(path, "utf8")) === token;
    } catch {
      return false;
    }
  };
  return {
    stillHeld,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      opts.clearInterval(timer);
      try {
        const raw = await readFile(path, "utf8");
        // Unlink only our own file: the token, then the identity of the file at the path
        // against the descriptor we hold (a successor's file is another inode). A successor
        // that replaces the file between this check and the unlink loses its lock file, but
        // not its data: its next publish fails `stillHeld()` and writes nothing (fencing).
        if (tokenIn(raw) === token) {
          await opts.beforeReleaseUnlink?.();
          if (await sameFile(held, path)) await unlink(path);
        }
      } catch {
        // best-effort
      } finally {
        await held.close().catch(() => {});
      }
    },
  };
};

export const acquireFileLockHandle = async (
  path: string,
  opts?: AcquireFileLockOptions,
): Promise<FileLockHandle> => {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS;
  const orphanMs = opts?.orphanMs ?? LOCK_ORPHAN_MS;
  const sleep = opts?.sleep ?? defaultSleep;
  const isAlive = opts?.isAlive ?? defaultIsAlive;
  const now = opts?.now ?? Date.now;
  const handleOpts = {
    heartbeatMs: opts?.heartbeatMs ?? LOCK_ORPHAN_MS / 4,
    setInterval: opts?.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms)),
    clearInterval:
      opts?.clearInterval ??
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handle setInterval above returned
      ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>)),
    now,
    beforeReleaseUnlink: opts?.beforeReleaseUnlink,
  };
  const token = randomUUID();

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const startedAt = now();
  let sleptMs = 0;

  for (;;) {
    const created = await writeLockFile(path, token, now());
    if (created) {
      return makeHandle(path, token, created, handleOpts);
    }

    const judgedRaw = await isHolderDead(path, orphanMs, isAlive, now());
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
          } else {
            const retaken = await writeLockFile(path, token, now());
            if (retaken) return makeHandle(path, token, retaken, handleOpts);
          }
        } finally {
          await unlink(stalePath).catch(() => {});
        }
      }
    }

    if (sleptMs >= waitMs || now() - startedAt >= waitMs) {
      throw new CredentialLockBusyError();
    }

    await sleep(LOCK_POLL_MS);
    sleptMs += LOCK_POLL_MS;
  }
};

/** The lock file for refreshes of the credential named `key`, beside the vault's `vaultLockPath`. */
export const refreshLockPath = (vaultLockPath: string, key: string): string => {
  const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return join(dirname(vaultLockPath), `refresh-${name}.lock`);
};

/**
 * `SecretStore.refreshing` for a store that lives in this process's memory: calls for one key
 * run one at a time, calls for different keys don't wait for each other.
 */
export const inProcessRefreshing = (): (<T>(key: string, run: () => Promise<T>) => Promise<T>) => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: the last call queued per key
  const tails = new Map<string, Promise<void>>();
  return (key, run) => {
    const before = tails.get(key);
    const result = before ? before.then(run) : run();
    const ended = (): void => {
      if (tails.get(key) === tail) tails.delete(key);
    };
    const tail = result.then(ended, ended);
    tails.set(key, tail);
    return result;
  };
};

/** `acquireFileLockHandle` for callers that only release. */
export const acquireFileLock = async (
  path: string,
  opts?: AcquireFileLockOptions,
): Promise<() => Promise<void>> => {
  const handle = await acquireFileLockHandle(path, opts);
  return () => handle.release();
};
