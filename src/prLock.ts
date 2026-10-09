// One PR's ownership lock: an exclusive OS lock the kernel holds for this
// process through an open SQLite handle (review-revision spec §2.5). A second
// process is refused at once, and the lock goes away with the process however
// it exits, so there is no pid check and no stale-lock takeover. The pragma
// alone takes no lock; the write transaction does, and exclusive locking mode
// keeps it after the commit.

import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

export interface PrLock {
  /** Releases the lock (closes the database handle). Idempotent. */
  close(): void;
}

let sqlite: Promise<typeof DatabaseSyncType> | null = null;

/** Whether a process warning is the one Node prints the first time `node:sqlite` loads. */
const isSqliteWarning = (warning: string | Error): boolean =>
  (typeof warning === "string" ? warning : warning.message).includes("SQLite");

/**
 * `node:sqlite`, loaded once. Node 22 prints an ExperimentalWarning the first
 * time it loads; that one warning is dropped, every other passes through.
 */
const loadSqlite = (): Promise<typeof DatabaseSyncType> => {
  sqlite ??= (async () => {
    const emit = process.emitWarning.bind(process);
    const filtered: typeof process.emitWarning = (warning: string | Error, ...rest: never[]) => {
      if (isSqliteWarning(warning)) return;
      emit(warning, ...rest);
    };
    process.emitWarning = filtered;
    try {
      return (await import("node:sqlite")).DatabaseSync;
    } finally {
      process.emitWarning = emit;
    }
  })();
  return sqlite;
};

const isLocked = (error: unknown): boolean =>
  error instanceof Error && /database is locked/.test(error.message);

/** Takes the exclusive lock at `path`, or answers null when another holder has it. */
export const tryLock = async (path: string): Promise<PrLock | null> => {
  const DatabaseSync = await loadSqlite();
  let db: DatabaseSyncType | undefined;
  try {
    db = new DatabaseSync(path);
    db.exec(
      "PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS ownership (id INTEGER); COMMIT;",
    );
  } catch (error) {
    try {
      db?.close();
    } catch {
      // A handle that never opened has nothing to release.
    }
    if (isLocked(error)) return null;
    throw error;
  }
  const held = db;
  let open = true;
  return {
    close: () => {
      if (!open) return;
      open = false;
      held.close();
    },
  };
};
