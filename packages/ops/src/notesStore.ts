import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { hashObjectWrite, readBlobsBatch, runGit, runGitChecked } from "./gitBlob.ts";
import { clearWipJournal, readWipJournalRaw, resolveHeadCommitOid } from "./journal.ts";
import {
  ABSENT_BLOB_OID,
  canonicalizeBundleJson,
  parseOpBundle,
  type BlobOid,
  type OpBundleV1,
  type OpPrimitive,
  type RepoPath,
} from "./schema.ts";

export const OPS_NOTES_REF = "refs/notes/ops";
export const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const fanout = (oid: string): string => oid.slice(0, 2);

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const gitBotEnv = (extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "purr-ops",
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "purr-ops@local",
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "purr-ops",
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "purr-ops@local",
  ...extra,
});

/** Resolves a ref/rev to its 40-hex OID, or null if missing. */
export const resolveRefOid = async (repoDir: string, ref: string): Promise<string | null> => {
  const res = await runGit(repoDir, ["rev-parse", "--verify", "--quiet", ref]);
  if (res.exitCode !== 0) return null;
  const oid = res.stdout.toString("utf8").trim();
  return /^[0-9a-f]{40}$/.test(oid) ? oid : null;
};

/** Resolves the first parent commit OID (or null for root commit). */
export const resolveFirstParentOid = async (
  repoDir: string,
  commitOid: string,
): Promise<string | null> => {
  const out = (await runGitChecked(repoDir, ["rev-list", "--parents", "-n", "1", commitOid]))
    .toString("utf8")
    .trim();
  const parts = out.split(/\s+/);
  return parts[1] && /^[0-9a-f]{40}$/.test(parts[1]) ? parts[1] : null;
};

/** Returns blob OIDs for the given `paths` in `rev` (ABSENT_BLOB_OID when absent or rev is null). */
export const getTreeBlobOids = async (
  repoDir: string,
  rev: string | null,
  paths: readonly RepoPath[],
): Promise<Record<RepoPath, BlobOid>> => {
  const out: Record<RepoPath, BlobOid> = {};
  for (const p of paths) out[p] = ABSENT_BLOB_OID;
  if (!rev || rev === ABSENT_BLOB_OID || paths.length === 0) {
    return out;
  }

  const res = await runGit(repoDir, ["ls-tree", "-r", "-z", rev, "--", ...paths]);
  if (res.exitCode !== 0) return out;

  const entries = res.stdout.toString("utf8").split("\0");
  for (const entry of entries) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).split(" ");
    const path = entry.slice(tabIdx + 1);
    const kind = meta[1];
    const oid = meta[2];
    if (kind === "blob" && oid && /^[0-9a-f]{40}$/.test(oid)) {
      out[path] = oid;
    }
  }
  return out;
};

export interface TreeDiffEntry {
  readonly path: RepoPath;
  readonly baseOid: BlobOid;
  readonly headOid: BlobOid;
}

/** Returns per-path (baseOid, headOid) pairs for every file changed between `baseRev` and `headRev`. */
export const diffTreeRaw = async (
  repoDir: string,
  baseRev: string | null,
  headRev: string,
): Promise<TreeDiffEntry[]> => {
  const baseTree = !baseRev || baseRev === ABSENT_BLOB_OID ? EMPTY_TREE_OID : baseRev;
  const stdout = await runGitChecked(repoDir, [
    "diff-tree",
    "-r",
    "--no-renames",
    "--raw",
    "-z",
    baseTree,
    headRev,
  ]);
  const tokens = stdout.toString("utf8").split("\0");
  const entries: TreeDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i];
    i++;
    if (!meta || !meta.startsWith(":")) continue;
    const path = tokens[i];
    i++;
    if (!path) continue;
    const parts = meta.slice(1).split(" ");
    const oldMode = parts[0];
    const newMode = parts[1];
    if (oldMode === "160000" || newMode === "160000") continue;
    const baseOid = parts[2] ?? ABSENT_BLOB_OID;
    const headOid = parts[3] ?? ABSENT_BLOB_OID;
    entries.push({ path, baseOid, headOid });
  }
  return entries;
};

const pathsTouchedByOp = (op: OpPrimitive): RepoPath[] => {
  if (op.kind === "move_span") {
    return op.srcPath === op.dstPath ? [op.srcPath] : [op.srcPath, op.dstPath];
  }
  if (op.kind === "delete_span") {
    return [op.path];
  }
  return op.targets.map((t) => t.path);
};

export interface SealResult {
  readonly bundleOid: BlobOid;
  readonly bundle: OpBundleV1;
  readonly notesCommitOid: BlobOid;
}

/** Writes an OpBundleV1 and its content-addressed indices into `refs/notes/ops` without touching working tree or `.git/index`. */
export const writeBundleToNotes = async (
  repoDir: string,
  bundle: OpBundleV1,
  notesRef: string = OPS_NOTES_REF,
): Promise<SealResult> => {
  const canonicalJson = canonicalizeBundleJson(bundle);
  const bundleOid = await hashObjectWrite(repoDir, Buffer.from(canonicalJson, "utf8"));
  const emptyBlobOid = await hashObjectWrite(repoDir, new Uint8Array(0));

  const indexLines: string[] = [];
  indexLines.push(`100644 blob ${bundleOid}\tbundles/${fanout(bundleOid)}/${bundleOid}.json`);

  const inOids = new Set<BlobOid>();
  const outOids = new Set<BlobOid>();
  const allBlobs = new Set<BlobOid>();
  const touchedPaths = new Set<RepoPath>();

  for (const step of bundle.steps) {
    for (const p of pathsTouchedByOp(step.op)) touchedPaths.add(p);
    for (const [p, oid] of Object.entries(step.inputs)) {
      touchedPaths.add(p);
      if (oid !== ABSENT_BLOB_OID) {
        inOids.add(oid);
        allBlobs.add(oid);
      }
    }
    for (const [p, oid] of Object.entries(step.outputs)) {
      touchedPaths.add(p);
      if (oid !== ABSENT_BLOB_OID) {
        outOids.add(oid);
        allBlobs.add(oid);
      }
    }
  }

  for (const [p, oid] of Object.entries(bundle.boundary.baseBlobs)) {
    touchedPaths.add(p);
    if (oid !== ABSENT_BLOB_OID && oid !== bundle.boundary.headBlobs[p]) {
      inOids.add(oid);
      allBlobs.add(oid);
    }
  }
  for (const [p, oid] of Object.entries(bundle.boundary.headBlobs)) {
    touchedPaths.add(p);
    if (oid !== ABSENT_BLOB_OID && oid !== bundle.boundary.baseBlobs[p]) {
      outOids.add(oid);
      allBlobs.add(oid);
    }
  }

  for (const oid of inOids) {
    indexLines.push(`100644 blob ${emptyBlobOid}\tby-in/${fanout(oid)}/${oid}/${bundleOid}`);
  }
  for (const oid of outOids) {
    indexLines.push(`100644 blob ${emptyBlobOid}\tby-out/${fanout(oid)}/${oid}/${bundleOid}`);
  }
  for (const oid of allBlobs) {
    indexLines.push(`100644 blob ${oid}\tblobs/${fanout(oid)}/${oid}`);
  }
  for (const path of touchedPaths) {
    const pathHash = sha256Hex(path);
    indexLines.push(
      `100644 blob ${emptyBlobOid}\trecipes/${fanout(pathHash)}/${pathHash}/${bundleOid}`,
    );
  }

  const indexPayload = `${indexLines.join("\n")}\n`;
  const rawGitDir = (await runGitChecked(repoDir, ["rev-parse", "--git-dir"]))
    .toString("utf8")
    .trim();
  const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(repoDir, rawGitDir);

  for (let attempt = 0; attempt < 3; attempt++) {
    const tmpIndexPath = join(gitDir, `purr-ops-notes.idx.${process.pid}.${Date.now()}.${attempt}`);
    const env = gitBotEnv({ GIT_INDEX_FILE: tmpIndexPath });
    try {
      const parentCommit = await resolveRefOid(repoDir, notesRef);
      if (parentCommit) {
        await runGitChecked(repoDir, ["read-tree", parentCommit], { env });
      }
      await runGitChecked(repoDir, ["update-index", "--index-info"], {
        input: indexPayload,
        env,
      });
      const treeOid = (await runGitChecked(repoDir, ["write-tree"], { env }))
        .toString("utf8")
        .trim();
      const commitArgs = ["commit-tree", treeOid];
      if (parentCommit) {
        commitArgs.push("-p", parentCommit);
      }
      commitArgs.push("-m", "purr-ops: seal bundle");
      const newCommitOid = (await runGitChecked(repoDir, commitArgs, { env }))
        .toString("utf8")
        .trim();

      const updateArgs = parentCommit
        ? ["update-ref", notesRef, newCommitOid, parentCommit]
        : ["update-ref", notesRef, newCommitOid, ABSENT_BLOB_OID];
      const updateRes = await runGit(repoDir, updateArgs);
      if (updateRes.exitCode === 0) {
        return { bundleOid, bundle, notesCommitOid: newCommitOid };
      }
    } finally {
      await rm(tmpIndexPath, { force: true });
    }
  }

  throw new Error(`Failed to update ${notesRef} after concurrent retries`);
};

/**
 * Seals the worktree's WIP journal into `refs/notes/ops` for the committed snapshot `commitRef`
 * (typically invoked from `post-commit` when HEAD has just moved to the new commit) and clears `wip.json`.
 */
export const sealWorktreeCommit = async (
  worktreeDir: string,
  commitRef: string = "HEAD",
  notesRef: string = OPS_NOTES_REF,
): Promise<SealResult | null> => {
  const commitOid = await resolveRefOid(worktreeDir, commitRef);
  if (!commitOid) return null;

  const rawJournal = await readWipJournalRaw(worktreeDir);
  if (!rawJournal || rawJournal.steps.length === 0) {
    return null;
  }

  const parentOid = await resolveFirstParentOid(worktreeDir, commitOid);
  const expectedBase = parentOid ?? ABSENT_BLOB_OID;
  if (rawJournal.headCommitOid !== expectedBase && rawJournal.headCommitOid !== commitOid) {
    await clearWipJournal(worktreeDir);
    return null;
  }

  const touchedPaths = new Set<RepoPath>();
  for (const step of rawJournal.steps) {
    for (const p of pathsTouchedByOp(step.op)) touchedPaths.add(p);
    for (const p of Object.keys(step.inputs)) touchedPaths.add(p);
    for (const p of Object.keys(step.outputs)) touchedPaths.add(p);
  }
  const pathList = [...touchedPaths].toSorted();
  const [baseBlobs, headBlobs] = await Promise.all([
    getTreeBlobOids(worktreeDir, parentOid, pathList),
    getTreeBlobOids(worktreeDir, commitOid, pathList),
  ]);

  const bundle: OpBundleV1 = {
    v: 1,
    steps: rawJournal.steps.map(({ op, inputs, outputs }) => ({ op, inputs, outputs })),
    boundary: { baseBlobs, headBlobs },
  };

  const sealed = await writeBundleToNotes(worktreeDir, bundle, notesRef);
  await clearWipJournal(worktreeDir);
  return sealed;
};

/** Reads and parses a single OpBundleV1 from `refs/notes/ops`. */
export const readBundleFromNotes = async (
  repoDir: string,
  notesRef: string,
  bundleOid: BlobOid,
): Promise<OpBundleV1 | null> => {
  const spec = `${notesRef}:bundles/${fanout(bundleOid)}/${bundleOid}.json`;
  const res = await runGit(repoDir, ["cat-file", "blob", spec]);
  if (res.exitCode !== 0) return null;
  try {
    return parseOpBundle(res.stdout);
  } catch {
    return null;
  }
};

/** Batch-loads multiple OpBundleV1 entries by OID from `refs/notes/ops`. */
export const readBundlesBatch = async (
  repoDir: string,
  bundleOids: readonly BlobOid[],
): Promise<Map<BlobOid, OpBundleV1>> => {
  const loaded = await readBlobsBatch(repoDir, bundleOids);
  const out = new Map<BlobOid, OpBundleV1>();
  for (const [oid, bytes] of loaded) {
    if (!bytes) continue;
    try {
      out.set(oid, parseOpBundle(bytes));
    } catch {
      // Untrusted/oversized/corrupt bundle ignored cleanly.
    }
  }
  return out;
};

const listTreeNames = async (
  repoDir: string,
  notesRef: string,
  subpath: string,
): Promise<BlobOid[]> => {
  const res = await runGit(repoDir, ["ls-tree", "--name-only", `${notesRef}:${subpath}`]);
  if (res.exitCode !== 0) return [];
  return res.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((oid) => /^[0-9a-f]{40}$/.test(oid));
};

export const listBundlesForOutBlob = (
  repoDir: string,
  notesRef: string,
  outBlobOid: BlobOid,
): Promise<BlobOid[]> =>
  outBlobOid === ABSENT_BLOB_OID
    ? Promise.resolve([])
    : listTreeNames(repoDir, notesRef, `by-out/${fanout(outBlobOid)}/${outBlobOid}`);

export const listBundlesForInBlob = (
  repoDir: string,
  notesRef: string,
  inBlobOid: BlobOid,
): Promise<BlobOid[]> =>
  inBlobOid === ABSENT_BLOB_OID
    ? Promise.resolve([])
    : listTreeNames(repoDir, notesRef, `by-in/${fanout(inBlobOid)}/${inBlobOid}`);

export const listRecipeBundlesForPath = (
  repoDir: string,
  notesRef: string,
  path: RepoPath,
): Promise<BlobOid[]> => {
  const pathHash = sha256Hex(path);
  return listTreeNames(repoDir, notesRef, `recipes/${fanout(pathHash)}/${pathHash}`);
};

/**
 * Union-merges `sourceRef` into `targetRef` using worktree-free `git merge-tree --write-tree`.
 * Because all entries under `refs/notes/ops` are content-addressed, disjoint writes never conflict.
 */
export const unionMergeNotesRef = async (
  repoDir: string,
  targetRef: string,
  sourceRef: string,
): Promise<string | null> => {
  const sourceCommit = await resolveRefOid(repoDir, sourceRef);
  if (!sourceCommit) return await resolveRefOid(repoDir, targetRef);

  const targetCommit = await resolveRefOid(repoDir, targetRef);
  if (!targetCommit) {
    await runGitChecked(repoDir, ["update-ref", targetRef, sourceCommit]);
    return sourceCommit;
  }
  if (targetCommit === sourceCommit) return targetCommit;

  const isSourceAncestor = await runGit(repoDir, [
    "merge-base",
    "--is-ancestor",
    sourceCommit,
    targetCommit,
  ]);
  if (isSourceAncestor.exitCode === 0) return targetCommit;

  const isTargetAncestor = await runGit(repoDir, [
    "merge-base",
    "--is-ancestor",
    targetCommit,
    sourceCommit,
  ]);
  if (isTargetAncestor.exitCode === 0) {
    await runGitChecked(repoDir, ["update-ref", targetRef, sourceCommit, targetCommit]);
    return sourceCommit;
  }

  const mergeRes = await runGitChecked(repoDir, [
    "merge-tree",
    "--write-tree",
    "--allow-unrelated-histories",
    targetCommit,
    sourceCommit,
  ]);
  const treeOid = mergeRes.toString("utf8").split("\n")[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/.test(treeOid)) {
    throw new Error(`Unexpected git merge-tree output: ${treeOid}`);
  }

  const env = gitBotEnv();
  const mergedCommit = (
    await runGitChecked(
      repoDir,
      ["commit-tree", treeOid, "-p", targetCommit, "-p", sourceCommit, "-m", "purr-ops: union"],
      { env },
    )
  )
    .toString("utf8")
    .trim();

  await runGitChecked(repoDir, ["update-ref", targetRef, mergedCommit, targetCommit]);
  return mergedCommit;
};

/**
 * Fetches `refs/notes/ops` from `remote`, union-merges into local `refs/notes/ops`,
 * and pushes local `refs/notes/ops` back to `remote` (with retry on concurrent race).
 */
export const syncNotesWithRemote = async (
  repoDir: string,
  remote: string = "origin",
  notesRef: string = OPS_NOTES_REF,
): Promise<void> => {
  const remoteTempRef = "refs/notes/ops-remote-sync";
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await runGit(repoDir, ["update-ref", "-d", remoteTempRef]);
      const fetchRes = await runGit(repoDir, [
        "fetch",
        "--quiet",
        remote,
        `${notesRef}:${remoteTempRef}`,
      ]);
      if (fetchRes.exitCode === 0) {
        await unionMergeNotesRef(repoDir, notesRef, remoteTempRef);
      }

      const localCommit = await resolveRefOid(repoDir, notesRef);
      if (!localCommit) return;

      const pushRes = await runGit(repoDir, [
        "push",
        "--no-verify",
        "--quiet",
        remote,
        `${notesRef}:${notesRef}`,
      ]);
      if (pushRes.exitCode === 0) return;
    }
    throw new Error(`Failed to sync ${notesRef} with remote '${remote}' after retry`);
  } finally {
    await runGit(repoDir, ["update-ref", "-d", remoteTempRef]);
  }
};

export { resolveHeadCommitOid };
