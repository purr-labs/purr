// One JSON file, read again only when its stat signature changes, written atomically.
// `settings.json`, `identity-choices.json` and `identity-reach.json` use it.
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type PathLike,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** What a read found. `data` is always a value: `empty()` when the file could not be used. */
export type JsonFileRead<T> =
  /** Read and decoded; a missing file reads as `empty()` (memoized as "missing"). */
  | { kind: "ok"; data: T }
  /** The text is not JSON: `empty()`, not memoized. A write may replace it. */
  | { kind: "unparsable"; data: T }
  /**
   * The stat or the read threw (not ENOENT/ENOTDIR): not memoized. `empty()`, unless only
   * the stat failed and the read still worked.
   */
  | { kind: "unreadable"; data: T };

export interface JsonFileStore<T> {
  read(): JsonFileRead<T>;
  /** `read().data`. */
  get(): T;
  /** Writes `data` as the whole file: a temp file in a 0700 directory, 0600, then a rename. */
  set(data: T): void;
}

/** The file system calls the store makes; tests inject one to act between or count them. */
export interface JsonFileSystem {
  statSync: (
    path: PathLike,
    options: { bigint: true },
  ) => {
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  };
  readFileSync: (path: PathLike, encoding: BufferEncoding) => string;
  mkdirSync: (path: PathLike, options?: { recursive?: boolean; mode?: number }) => unknown;
  writeFileSync: (path: PathLike, data: string, options?: { mode?: number }) => void;
  renameSync: (oldPath: PathLike, newPath: PathLike) => void;
  rmSync: (path: PathLike, options?: { force?: boolean }) => void;
}

const nodeFs: JsonFileSystem = {
  statSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
};

const isMissing = (err: unknown): boolean => {
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : null;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * The file's version: its stat signature and inode; "missing" when it does not exist; null
 * when the stat failed for another reason, so nothing may be memoized.
 */
const versionOf = (
  fs: JsonFileSystem,
  path: string,
): { signature: string; ino: bigint } | "missing" | null => {
  try {
    const s = fs.statSync(path, { bigint: true });
    return { signature: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, ino: s.ino };
  } catch (err) {
    return isMissing(err) ? "missing" : null;
  }
};

/**
 * A JSON file read again only when its stat signature changes. The settings file is checked
 * on every multi-identity PR request, and another purr process can rewrite either file at
 * any time, so neither an in-process cache nor a TTL would be correct: a stat is. Not
 * `fs.watch`: its events arrive late and differ by platform, so reads would go stale.
 * Only a successful read or a missing file is memoized; a failed read answers `empty()` for
 * that call alone. `parse` reads the file's text (default `JSON.parse`). `decode` always
 * gives a value: a wrong shape decodes to an empty value that carries its own facts (for
 * example a newer version). `fs` defaults to node's.
 */
export const createJsonFileStore = <T>(
  path: string,
  options: {
    decode: (raw: unknown) => T;
    empty: () => T;
    parse?: (text: string) => unknown;
    fs?: JsonFileSystem;
  },
): JsonFileStore<T> => {
  const { decode, empty } = options;
  const fs = options.fs ?? nodeFs;
  const parse = options.parse ?? JSON.parse;
  let memo: { signature: string; data: T } | null = null;

  /** The file's contents, decoded, or why they could not be. */
  const load = (): JsonFileRead<T> => {
    let text: string;
    try {
      text = fs.readFileSync(path, "utf8");
    } catch {
      return { kind: "unreadable", data: empty() };
    }
    try {
      return { kind: "ok", data: decode(parse(text)) };
    } catch (err) {
      // `JSON.parse` throws SyntaxError on text that is not JSON; anything else is a failed read.
      return { kind: err instanceof SyntaxError ? "unparsable" : "unreadable", data: empty() };
    }
  };

  const read = (): JsonFileRead<T> => {
    const version = versionOf(fs, path);
    if (version === null) {
      memo = null;
      const loaded = load();
      return { kind: "unreadable", data: loaded.data };
    }
    const signature = version === "missing" ? "missing" : version.signature;
    if (memo?.signature !== signature) {
      const loaded: JsonFileRead<T> =
        version === "missing" ? { kind: "ok", data: empty() } : load();
      if (loaded.kind !== "ok") {
        memo = null;
        return loaded;
      }
      memo = { signature, data: loaded.data };
    }
    // A copy: no caller can change what the next read returns.
    return { kind: "ok", data: structuredClone(memo.data) };
  };

  return {
    read,
    get: (): T => read().data,
    set(data: T): void {
      const dir = dirname(path);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = join(dir, `.tmp-${randomUUID()}`);
      const text = JSON.stringify(data, null, 2);
      fs.writeFileSync(tmpPath, text, { mode: 0o600 });
      let written: bigint;
      try {
        written = fs.statSync(tmpPath, { bigint: true }).ino;
        fs.renameSync(tmpPath, path);
      } catch (err) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
      // What was written, as a read would see it, without reading the file back. Another
      // writer may hold a different lock (keychain vs file fallback), or none, so the
      // version counts only when its inode is still this write's; otherwise the next read
      // reads the file.
      const version = versionOf(fs, path);
      memo =
        version !== null && version !== "missing" && version.ino === written
          ? { signature: version.signature, data: decode(JSON.parse(text)) }
          : null;
    },
  };
};
