import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { ABSENT_BLOB_OID, type BlobOid } from "./schema.ts";

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export interface BlobStore {
  getBlob(oid: BlobOid): Promise<Uint8Array | null>;
  getBlobs(oids: readonly BlobOid[]): Promise<Map<BlobOid, Uint8Array | null>>;
}

/** Computes the exact Git SHA-1 blob OID in memory without spawning a subprocess. */
export const gitBlobOid = (bytes: Uint8Array | null): BlobOid => {
  if (bytes === null) return ABSENT_BLOB_OID;
  const hash = createHash("sha1");
  hash.update(`blob ${bytes.byteLength}\0`);
  hash.update(bytes);
  return hash.digest("hex");
};

/** Executes a git command asynchronously and returns raw stdout bytes plus decoded stderr. */
export const runGit = (
  cwd: string,
  args: readonly string[],
  options?: { input?: Uint8Array | string; env?: NodeJS.ProcessEnv },
): Promise<GitCommandResult> =>
  new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: options?.env ?? process.env,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    if (options?.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });

/** Runs a git command and throws if exitCode !== 0. */
export const runGitChecked = async (
  cwd: string,
  args: readonly string[],
  options?: { input?: Uint8Array | string; env?: NodeJS.ProcessEnv },
): Promise<Buffer> => {
  const res = await runGit(cwd, args, options);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.trim()}`);
  }
  return res.stdout;
};

/** Writes bytes into the repository object database via `git hash-object -w --stdin`. */
export const hashObjectWrite = async (
  repoDir: string,
  bytes: Uint8Array | null,
): Promise<BlobOid> => {
  if (bytes === null) return ABSENT_BLOB_OID;
  const out = await runGitChecked(repoDir, ["hash-object", "-w", "--stdin"], { input: bytes });
  const oid = out.toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(oid)) {
    throw new Error(`Unexpected git hash-object output: ${oid}`);
  }
  return oid;
};

/** Reads multiple Git blobs in one `git cat-file --batch` invocation. */
export const readBlobsBatch = async (
  repoDir: string,
  oids: Iterable<BlobOid>,
): Promise<Map<BlobOid, Uint8Array | null>> => {
  const result = new Map<BlobOid, Uint8Array | null>();
  const uniqueNonAbsent: BlobOid[] = [];
  const seen = new Set<BlobOid>();

  for (const oid of oids) {
    if (oid === ABSENT_BLOB_OID) {
      result.set(oid, null);
      continue;
    }
    if (!seen.has(oid)) {
      seen.add(oid);
      uniqueNonAbsent.push(oid);
    }
  }

  if (uniqueNonAbsent.length === 0) return result;

  const input = `${uniqueNonAbsent.join("\n")}\n`;
  const stdout = await runGitChecked(repoDir, ["cat-file", "--batch"], { input });

  let offset = 0;
  for (const expectedOid of uniqueNonAbsent) {
    if (offset >= stdout.length) {
      throw new Error(`Truncated git cat-file --batch output at ${expectedOid}`);
    }
    const nlIndex = stdout.indexOf(0x0a, offset);
    if (nlIndex === -1) {
      throw new Error(`Malformed git cat-file --batch header for ${expectedOid}`);
    }
    const header = stdout.subarray(offset, nlIndex).toString("utf8");
    offset = nlIndex + 1;

    if (header.endsWith(" missing")) {
      result.set(expectedOid, null);
      continue;
    }

    const parts = header.split(" ");
    const kind = parts[1];
    const size = Number.parseInt(parts[2] ?? "", 10);
    if (!Number.isFinite(size) || size < 0 || offset + size > stdout.length) {
      throw new Error(`Invalid git cat-file --batch size header: ${header}`);
    }

    const payload = new Uint8Array(stdout.subarray(offset, offset + size));
    offset += size;
    if (offset < stdout.length && stdout[offset] === 0x0a) {
      offset += 1;
    }
    result.set(expectedOid, kind === "blob" ? payload : null);
  }

  return result;
};

/** Creates a caching BlobStore backed by `git cat-file --batch` on `repoDir`. */
export const createRepoBlobStore = (repoDir: string): BlobStore => {
  const cache = new Map<BlobOid, Uint8Array | null>();
  cache.set(ABSENT_BLOB_OID, null);

  return {
    async getBlob(oid: BlobOid): Promise<Uint8Array | null> {
      if (cache.has(oid)) return cache.get(oid) ?? null;
      const loaded = await readBlobsBatch(repoDir, [oid]);
      const bytes = loaded.get(oid) ?? null;
      cache.set(oid, bytes);
      return bytes;
    },

    async getBlobs(oids: readonly BlobOid[]): Promise<Map<BlobOid, Uint8Array | null>> {
      const missing: BlobOid[] = [];
      for (const oid of oids) {
        if (!cache.has(oid)) missing.push(oid);
      }
      if (missing.length > 0) {
        const loaded = await readBlobsBatch(repoDir, missing);
        for (const [oid, bytes] of loaded) {
          cache.set(oid, bytes);
        }
      }
      const out = new Map<BlobOid, Uint8Array | null>();
      for (const oid of oids) {
        out.set(oid, cache.get(oid) ?? null);
      }
      return out;
    },
  };
};
