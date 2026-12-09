import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";

import { applyOpAsync } from "./index.ts";
import { hashObjectWrite, runGit, runGitChecked } from "./gitBlob.ts";
import {
  ABSENT_BLOB_OID,
  blobOidSchema,
  isValidRepoPath,
  opPrimitiveSchema,
  repoPathSchema,
  type BlobOid,
  type GrammarProvider,
  type OpApplyResult,
  type OpPrimitive,
  type OpReject,
  type RepoPath,
} from "./schema.ts";

export const journalStepSchema = z.object({
  id: z.string().min(1),
  op: opPrimitiveSchema,
  inputs: z.record(repoPathSchema, blobOidSchema),
  outputs: z.record(repoPathSchema, blobOidSchema),
  timestamp: z.string().min(1),
});

export const wipJournalSchema = z.object({
  v: z.literal(1),
  headCommitOid: blobOidSchema,
  lastBlobs: z.record(repoPathSchema, blobOidSchema),
  steps: z.array(journalStepSchema),
});

export type JournalStep = z.infer<typeof journalStepSchema>;
export type WipJournal = z.infer<typeof wipJournalSchema>;

export interface ExecuteOpSuccess {
  readonly ok: true;
  readonly step: JournalStep;
  readonly applyResult: OpApplyResult;
  readonly journal: WipJournal;
}

export type ExecuteOpOutcome = ExecuteOpSuccess | OpReject;

/** Resolves `$(git rev-parse --git-path purr-ops)/wip.json` for a worktree or main checkout. */
export const resolveJournalPath = async (worktreeDir: string): Promise<string> => {
  const out = await runGitChecked(worktreeDir, ["rev-parse", "--git-path", "purr-ops"]);
  const raw = out.toString("utf8").trim();
  const dir = isAbsolute(raw) ? raw : resolve(worktreeDir, raw);
  return join(dir, "wip.json");
};

/** Resolves current HEAD commit OID (or ABSENT_BLOB_OID on an unborn branch). */
export const resolveHeadCommitOid = async (repoDir: string): Promise<BlobOid> => {
  const res = await runGit(repoDir, ["rev-parse", "--verify", "HEAD"]);
  if (res.exitCode !== 0) return ABSENT_BLOB_OID;
  const oid = res.stdout.toString("utf8").trim();
  return /^[0-9a-f]{40}$/.test(oid) ? oid : ABSENT_BLOB_OID;
};

/** Reads the raw WIP journal without pruning on HEAD movement (used during post-commit sealing). */
export const readWipJournalRaw = async (worktreeDir: string): Promise<WipJournal | null> => {
  const journalPath = await resolveJournalPath(worktreeDir);
  let rawText: string;
  try {
    rawText = await readFile(journalPath, "utf8");
  } catch {
    return null;
  }
  try {
    return wipJournalSchema.parse(JSON.parse(rawText));
  } catch {
    return null;
  }
};

/** Reads the worktree's WIP journal, pruning stale entries if HEAD moved without sealing. */
export const readWipJournal = async (worktreeDir: string): Promise<WipJournal> => {
  const [raw, headCommitOid] = await Promise.all([
    readWipJournalRaw(worktreeDir),
    resolveHeadCommitOid(worktreeDir),
  ]);

  if (!raw || raw.headCommitOid !== headCommitOid) {
    return { v: 1, headCommitOid, lastBlobs: {}, steps: [] };
  }
  return raw;
};

/** Atomically writes the worktree's WIP journal using temp file + rename. */
export const writeWipJournal = async (worktreeDir: string, journal: WipJournal): Promise<void> => {
  const journalPath = await resolveJournalPath(worktreeDir);
  const dir = dirname(journalPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `wip.json.tmp.${process.pid}.${Date.now()}`);
  await writeFile(tmpPath, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  await rename(tmpPath, journalPath);
};

/** Removes the worktree's WIP journal after sealing on commit. */
export const clearWipJournal = async (worktreeDir: string): Promise<void> => {
  const journalPath = await resolveJournalPath(worktreeDir);
  await rm(journalPath, { force: true });
};

const safeWorktreeFilePath = (worktreeDir: string, repoPath: RepoPath): string | null => {
  if (!isValidRepoPath(repoPath)) return null;
  const root = resolve(worktreeDir);
  const target = resolve(root, repoPath);
  if (!target.startsWith(`${root}${sep}`)) return null;
  return target;
};

const inputPathsForOp = (op: OpPrimitive): RepoPath[] => {
  if (op.kind === "move_span") {
    return op.srcPath === op.dstPath ? [op.srcPath] : [op.srcPath, op.dstPath];
  }
  if (op.kind === "delete_span") {
    return [op.path];
  }
  const seen = new Set<RepoPath>();
  for (const t of op.targets) seen.add(t.path);
  return [...seen];
};

const readDiskFileOrNull = async (diskPath: string): Promise<Uint8Array | null> => {
  try {
    return new Uint8Array(await readFile(diskPath));
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
};

const writeAtomicFile = async (diskPath: string, bytes: Uint8Array | null): Promise<void> => {
  if (bytes === null) {
    try {
      await unlink(diskPath);
    } catch (err) {
      if (
        err !== null &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      ) {
        return;
      }
      throw err;
    }
    return;
  }
  const dir = dirname(diskPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.purr-ops.tmp.${process.pid}.${Date.now()}`);
  await writeFile(tmpPath, bytes);
  await rename(tmpPath, diskPath);
};

/**
 * Executes an operation in a working tree following Spec §5.2:
 * 1. Snapshot disk PreBlobs into `.git/objects`
 * 2. Execute & verify `applyOpAsync` in memory
 * 3. Hash PostBlobs into `.git/objects`, write atomically to disk, and append to `wip.json`.
 */
export const executeOpInWorktree = async (
  worktreeDir: string,
  op: OpPrimitive,
  grammars?: GrammarProvider,
): Promise<ExecuteOpOutcome> => {
  const paths = inputPathsForOp(op);
  const inputMap = new Map<RepoPath, Uint8Array | null>();
  const preOids: Record<RepoPath, BlobOid> = {};

  for (const repoPath of paths) {
    const diskPath = safeWorktreeFilePath(worktreeDir, repoPath);
    if (!diskPath) {
      return { ok: false, reason: `Unsafe path rejected: ${repoPath}` };
    }
    const diskBytes = await readDiskFileOrNull(diskPath);
    inputMap.set(repoPath, diskBytes);
    preOids[repoPath] = await hashObjectWrite(worktreeDir, diskBytes);
  }

  const applyResult = await applyOpAsync(inputMap, op, grammars);
  if (!applyResult.ok) {
    return applyResult;
  }

  const postOids: Record<RepoPath, BlobOid> = {};
  for (const [repoPath, outBytes] of applyResult.outputs) {
    const diskPath = safeWorktreeFilePath(worktreeDir, repoPath);
    if (!diskPath) {
      return { ok: false, reason: `Unsafe output path rejected: ${repoPath}` };
    }
    postOids[repoPath] = await hashObjectWrite(worktreeDir, outBytes);
  }

  for (const [repoPath, outBytes] of applyResult.outputs) {
    const diskPath = safeWorktreeFilePath(worktreeDir, repoPath);
    if (!diskPath) continue;
    await writeAtomicFile(diskPath, outBytes);
  }

  const journal = await readWipJournal(worktreeDir);
  const stepIndex = journal.steps.length + 1;
  const hash = createHash("sha1")
    .update(`${stepIndex}:${JSON.stringify(preOids)}:${JSON.stringify(postOids)}`)
    .digest("hex")
    .slice(0, 8);

  const step: JournalStep = {
    id: `op-${stepIndex}-${hash}`,
    op,
    inputs: preOids,
    outputs: postOids,
    timestamp: new Date().toISOString(),
  };

  const nextLastBlobs: Record<RepoPath, BlobOid> = { ...journal.lastBlobs, ...postOids };
  const updatedJournal: WipJournal = {
    v: 1,
    headCommitOid: journal.headCommitOid,
    lastBlobs: nextLastBlobs,
    steps: [...journal.steps, step],
  };

  await writeWipJournal(worktreeDir, updatedJournal);

  return {
    ok: true,
    step,
    applyResult,
    journal: updatedJournal,
  };
};
