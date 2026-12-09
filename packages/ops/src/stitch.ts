import { applyOpAsync } from "./index.ts";
import { gitBlobOid, hashObjectWrite, readBlobsBatch, type BlobStore } from "./gitBlob.ts";
import {
  OPS_NOTES_REF,
  diffTreeRaw,
  getTreeBlobOids,
  listBundlesForInBlob,
  listBundlesForOutBlob,
  listRecipeBundlesForPath,
  readBundlesBatch,
  resolveFirstParentOid,
  resolveRefOid,
  writeBundleToNotes,
} from "./notesStore.ts";
import {
  ABSENT_BLOB_OID,
  MAX_CHAIN_STEPS,
  MAX_RECIPE_CANDIDATES,
  canonicalizeBundleJson,
  type BlobOid,
  type GrammarProvider,
  type OpBundleStep,
  type OpBundleV1,
  type OpPrimitive,
  type RepoPath,
} from "./schema.ts";
import { verifyChain, type VerifyChainOptions, type VerifyChainResult } from "./verify.ts";

export interface StitchOptions extends VerifyChainOptions {
  readonly notesRef?: string;
}

interface DiscoveredBundle {
  readonly bundleOid: BlobOid;
  readonly bundle: OpBundleV1;
}

const topoSortBundles = (bundles: readonly DiscoveredBundle[]): DiscoveredBundle[] => {
  // Build dependency edges: A precedes B if any output/head blob of A equals an input/base blob of B.
  const n = bundles.length;
  const outSets = bundles.map((b) => {
    const s = new Set<BlobOid>();
    for (const step of b.bundle.steps) {
      for (const oid of Object.values(step.outputs)) {
        if (oid !== ABSENT_BLOB_OID) s.add(oid);
      }
    }
    for (const oid of Object.values(b.bundle.boundary.headBlobs)) {
      if (oid !== ABSENT_BLOB_OID) s.add(oid);
    }
    return s;
  });
  const inSets = bundles.map((b) => {
    const s = new Set<BlobOid>();
    for (const step of b.bundle.steps) {
      for (const oid of Object.values(step.inputs)) {
        if (oid !== ABSENT_BLOB_OID) s.add(oid);
      }
    }
    for (const oid of Object.values(b.bundle.boundary.baseBlobs)) {
      if (oid !== ABSENT_BLOB_OID) s.add(oid);
    }
    return s;
  });

  const adj: number[][] = Array.from({ length: n }, () => []);
  const indegree: number[] = Array.from({ length: n }, () => 0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      let connected = false;
      for (const oid of outSets[i]!) {
        if (inSets[j]!.has(oid)) {
          connected = true;
          break;
        }
      }
      if (connected) {
        adj[i]!.push(j);
        indegree[j] = (indegree[j] ?? 0) + 1;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (indegree[i] === 0) queue.push(i);
  }
  const ordered: DiscoveredBundle[] = [];
  while (queue.length > 0) {
    const idx = queue.shift()!;
    ordered.push(bundles[idx]!);
    for (const next of adj[idx]!) {
      indegree[next] = (indegree[next] ?? 1) - 1;
      if (indegree[next] === 0) queue.push(next);
    }
  }

  if (ordered.length < n) {
    // Fallback if cycle exists: append any remaining in original order.
    const seen = new Set(ordered.map((b) => b.bundleOid));
    for (const b of bundles) {
      if (!seen.has(b.bundleOid)) ordered.push(b);
    }
  }
  return ordered;
};

const pathsOfStep = (step: OpBundleStep): RepoPath[] => {
  const paths = new Set<RepoPath>([...Object.keys(step.inputs), ...Object.keys(step.outputs)]);
  return [...paths];
};

const sliceOpForSinglePath = (op: OpPrimitive, path: RepoPath): OpPrimitive | null => {
  if (op.kind === "rename_id") {
    const matching = op.targets.filter((t) => t.path === path);
    if (matching.length === 0) return null;
    return {
      kind: "rename_id",
      oldName: op.oldName,
      newName: op.newName,
      targets: matching,
    };
  }
  if (op.kind === "delete_span") {
    return op.path === path ? op : null;
  }
  if (op.srcPath === path && op.dstPath === path) {
    return op;
  }
  return null;
};

/**
 * Reconstructs and verifies the operation chain explaining `baseRev -> headRev` from `refs/notes/ops`,
 * stitching across squashed commits via `by-out`/`by-in` BFS and falling back to `recipes/` when
 * commits were rebased without local hooks.
 */
export const stitchOpsForSpan = async (
  repoDir: string,
  baseRev: string | null,
  headRev: string,
  blobStore: BlobStore,
  grammars?: GrammarProvider,
  options?: StitchOptions,
): Promise<VerifyChainResult> => {
  const notesRef = options?.notesRef ?? OPS_NOTES_REF;
  const diffEntries = await diffTreeRaw(repoDir, baseRev, headRev);
  const baseBlobs: Record<RepoPath, BlobOid> = {};
  const headBlobs: Record<RepoPath, BlobOid> = {};
  for (const entry of diffEntries) {
    baseBlobs[entry.path] = entry.baseOid;
    headBlobs[entry.path] = entry.headOid;
  }

  if (diffEntries.length === 0) {
    return { verified: true, verifiedSteps: [], rejectedSteps: [], residuals: [] };
  }

  const notesCommit = await resolveRefOid(repoDir, notesRef);
  if (!notesCommit) {
    return verifyChain({ baseBlobs, headBlobs, steps: [] }, blobStore, grammars, options);
  }

  // Backward BFS from headBlobs (and forward from baseBlobs when a trailing residual exists).
  const discovered = new Map<BlobOid, OpBundleV1>();
  const visitedOutOids = new Set<BlobOid>();
  const visitedInOids = new Set<BlobOid>();
  const baseStopSet = new Set<BlobOid>(
    Object.values(baseBlobs).filter((oid) => oid !== ABSENT_BLOB_OID),
  );
  const headStopSet = new Set<BlobOid>(
    Object.values(headBlobs).filter((oid) => oid !== ABSENT_BLOB_OID),
  );

  const backQueue: BlobOid[] = [...headStopSet];
  while (backQueue.length > 0 && discovered.size < MAX_CHAIN_STEPS) {
    const outOid = backQueue.shift()!;
    if (visitedOutOids.has(outOid)) continue;
    visitedOutOids.add(outOid);

    const candidateOids = await listBundlesForOutBlob(repoDir, notesRef, outOid);
    const missingOids = candidateOids.filter((oid) => !discovered.has(oid));
    if (missingOids.length === 0) continue;

    const loaded = await readBundlesBatch(repoDir, missingOids);
    for (const [bundleOid, bundle] of loaded) {
      if (discovered.size >= MAX_CHAIN_STEPS) break;
      discovered.set(bundleOid, bundle);

      for (const step of bundle.steps) {
        for (const inOid of Object.values(step.inputs)) {
          if (inOid !== ABSENT_BLOB_OID && !baseStopSet.has(inOid) && !visitedOutOids.has(inOid)) {
            backQueue.push(inOid);
          }
        }
      }
      for (const baseOid of Object.values(bundle.boundary.baseBlobs)) {
        if (
          baseOid !== ABSENT_BLOB_OID &&
          !baseStopSet.has(baseOid) &&
          !visitedOutOids.has(baseOid)
        ) {
          backQueue.push(baseOid);
        }
      }
    }
  }

  // Also walk forward from baseBlobs ONLY for paths not already bridged from base -> head by backQueue.
  const backBridgedPaths = new Set<RepoPath>();
  const backFrontierInOids = new Set<BlobOid>();
  for (const bundle of discovered.values()) {
    for (const [p, bOid] of Object.entries(bundle.boundary.baseBlobs)) {
      if (bOid === baseBlobs[p]) backBridgedPaths.add(p);
      else if (bOid !== ABSENT_BLOB_OID) backFrontierInOids.add(bOid);
    }
    for (const step of bundle.steps) {
      for (const [p, inOid] of Object.entries(step.inputs)) {
        if (inOid === baseBlobs[p]) backBridgedPaths.add(p);
        else if (inOid !== ABSENT_BLOB_OID) backFrontierInOids.add(inOid);
      }
    }
  }

  const fwdStartOids = diffEntries
    .filter((e) => !backBridgedPaths.has(e.path) && e.baseOid !== ABSENT_BLOB_OID)
    .map((e) => e.baseOid);

  const fwdDiscovered = new Map<BlobOid, OpBundleV1>();
  const fwdQueue: BlobOid[] = [...fwdStartOids];
  while (fwdQueue.length > 0 && discovered.size + fwdDiscovered.size < MAX_CHAIN_STEPS) {
    const inOid = fwdQueue.shift()!;
    if (visitedInOids.has(inOid)) continue;
    visitedInOids.add(inOid);

    const candidateOids = await listBundlesForInBlob(repoDir, notesRef, inOid);
    const missingOids = candidateOids.filter(
      (oid) => !discovered.has(oid) && !fwdDiscovered.has(oid),
    );
    if (missingOids.length === 0) continue;

    const loaded = await readBundlesBatch(repoDir, missingOids);
    for (const [bundleOid, bundle] of loaded) {
      if (discovered.size + fwdDiscovered.size >= MAX_CHAIN_STEPS) break;
      const outOids: BlobOid[] = [];
      let loopsBackToBase = false;
      for (const step of bundle.steps) {
        for (const outOid of Object.values(step.outputs)) {
          if (outOid === ABSENT_BLOB_OID) continue;
          if (baseStopSet.has(outOid)) loopsBackToBase = true;
          outOids.push(outOid);
        }
      }
      if (loopsBackToBase) continue;

      fwdDiscovered.set(bundleOid, bundle);
      for (const outOid of outOids) {
        if (
          !headStopSet.has(outOid) &&
          !backFrontierInOids.has(outOid) &&
          !visitedInOids.has(outOid)
        ) {
          fwdQueue.push(outOid);
        }
      }
    }
  }

  // Only retain forward-discovered bundles that advance an unbridged path without colliding with backQueue paths.
  const backPaths = new Set<RepoPath>();
  for (const bundle of discovered.values()) {
    for (const p of Object.keys(bundle.boundary.headBlobs)) backPaths.add(p);
  }
  for (const [bundleOid, bundle] of fwdDiscovered) {
    const connectsToBack = Object.values(bundle.boundary.headBlobs).some(
      (o) => headStopSet.has(o) || backFrontierInOids.has(o),
    );
    const touchesUnclaimedTrailingPath = Object.keys(bundle.boundary.headBlobs).some(
      (p) => !backPaths.has(p) && diffEntries.some((d) => d.path === p),
    );
    if (connectsToBack || touchesUnclaimedTrailingPath) {
      discovered.set(bundleOid, bundle);
    }
  }

  const orderedBundles = topoSortBundles(
    [...discovered.entries()].map(([bundleOid, bundle]) => ({ bundleOid, bundle })),
  );

  const steps: OpBundleStep[] = [];
  const seenStepKeys = new Set<string>();
  const coveredPaths = new Set<RepoPath>();

  for (const { bundle } of orderedBundles) {
    for (const step of bundle.steps) {
      const key = canonicalizeBundleJson({
        v: 1,
        steps: [step],
        boundary: { baseBlobs: {}, headBlobs: {} },
      });
      if (seenStepKeys.has(key)) continue;
      seenStepKeys.add(key);
      steps.push(step);
      for (const p of pathsOfStep(step)) coveredPaths.add(p);
    }
  }

  // Recipe fallback for changed paths where by-out/by-in missed (e.g. Web-UI rebase without local hooks).
  for (const entry of diffEntries) {
    if (coveredPaths.has(entry.path)) continue;
    if (entry.baseOid === ABSENT_BLOB_OID || entry.headOid === ABSENT_BLOB_OID) continue;

    const recipeOids = (await listRecipeBundlesForPath(repoDir, notesRef, entry.path)).slice(
      0,
      MAX_RECIPE_CANDIDATES,
    );
    if (recipeOids.length === 0) continue;

    const candidateBundles = await readBundlesBatch(repoDir, recipeOids);
    const baseBytes = await blobStore.getBlob(entry.baseOid);
    if (!baseBytes) continue;

    let matched = false;
    for (const bundle of candidateBundles.values()) {
      for (const step of bundle.steps) {
        const singleOp = sliceOpForSinglePath(step.op, entry.path);
        if (!singleOp) continue;
        const applyRes = await applyOpAsync(new Map([[entry.path, baseBytes]]), singleOp, grammars);
        if (!applyRes.ok) continue;
        const outOid = gitBlobOid(applyRes.outputs.get(entry.path) ?? null);
        if (outOid === entry.headOid) {
          steps.push({
            op: singleOp,
            inputs: { [entry.path]: entry.baseOid },
            outputs: { [entry.path]: outOid },
          });
          coveredPaths.add(entry.path);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  // Hydrate boundary blobs for any ancillary paths referenced by steps that didn't change in baseRev..headRev.
  const ancillaryPaths = new Set<RepoPath>();
  for (const step of steps) {
    for (const p of pathsOfStep(step)) {
      if (baseBlobs[p] === undefined && headBlobs[p] === undefined) {
        ancillaryPaths.add(p);
      }
    }
  }
  if (ancillaryPaths.size > 0) {
    const pathList = [...ancillaryPaths];
    const [extraBase, extraHead] = await Promise.all([
      getTreeBlobOids(repoDir, baseRev, pathList),
      getTreeBlobOids(repoDir, headRev, pathList),
    ]);
    for (const p of pathList) {
      baseBlobs[p] = extraBase[p] ?? ABSENT_BLOB_OID;
      headBlobs[p] = extraHead[p] ?? ABSENT_BLOB_OID;
    }
  }

  return verifyChain({ baseBlobs, headBlobs, steps }, blobStore, grammars, options);
};

export interface RewriteCommitPair {
  readonly oldCommit: BlobOid;
  readonly newCommit: BlobOid;
}

/**
 * Re-anchors recorded operations after `git rebase` or `git commit --amend` (`post-rewrite` hook).
 * Re-executes symbolic operations against the new commit's parent tree and seals fresh bundles.
 */
export const rewriteOpsAfterCommits = async (
  repoDir: string,
  pairs: readonly RewriteCommitPair[],
  grammars?: GrammarProvider,
  notesRef: string = OPS_NOTES_REF,
): Promise<number> => {
  const notesCommit = await resolveRefOid(repoDir, notesRef);
  if (!notesCommit || pairs.length === 0) return 0;

  let sealedCount = 0;
  for (const pair of pairs) {
    const [oldParent, newParent] = await Promise.all([
      resolveFirstParentOid(repoDir, pair.oldCommit),
      resolveFirstParentOid(repoDir, pair.newCommit),
    ]);

    const [oldDiff, newDiff] = await Promise.all([
      diffTreeRaw(repoDir, oldParent, pair.oldCommit),
      diffTreeRaw(repoDir, newParent, pair.newCommit),
    ]);
    if (oldDiff.length === 0 || newDiff.length === 0) continue;

    // Collect bundles associated with the old commit's changed blobs.
    const oldOutOids = oldDiff.map((d) => d.headOid).filter((o) => o !== ABSENT_BLOB_OID);
    const oldInOids = oldDiff.map((d) => d.baseOid).filter((o) => o !== ABSENT_BLOB_OID);
    const candidateBundleOids = new Set<BlobOid>();
    for (const oid of oldOutOids) {
      for (const b of await listBundlesForOutBlob(repoDir, notesRef, oid)) {
        candidateBundleOids.add(b);
      }
    }
    for (const oid of oldInOids) {
      for (const b of await listBundlesForInBlob(repoDir, notesRef, oid)) {
        candidateBundleOids.add(b);
      }
    }
    if (candidateBundleOids.size === 0) continue;

    const oldBundles = await readBundlesBatch(repoDir, [...candidateBundleOids]);
    const newSteps: OpBundleStep[] = [];
    const newBaseBlobs: Record<RepoPath, BlobOid> = {};
    const newHeadBlobs: Record<RepoPath, BlobOid> = {};

    for (const entry of newDiff) {
      newBaseBlobs[entry.path] = entry.baseOid;
      newHeadBlobs[entry.path] = entry.headOid;
      if (entry.baseOid === ABSENT_BLOB_OID || entry.headOid === ABSENT_BLOB_OID) continue;

      for (const bundle of oldBundles.values()) {
        for (const step of bundle.steps) {
          const singleOp = sliceOpForSinglePath(step.op, entry.path);
          if (!singleOp) continue;
          const blobsMap = await readBlobsBatch(repoDir, [entry.baseOid]);
          const blobs = blobsMap.get(entry.baseOid) ?? null;
          if (!blobs) continue;
          const applyRes = await applyOpAsync(new Map([[entry.path, blobs]]), singleOp, grammars);
          if (!applyRes.ok) continue;
          const postBytes = applyRes.outputs.get(entry.path) ?? null;
          const postOid = await hashObjectWrite(repoDir, postBytes);
          newSteps.push({
            op: singleOp,
            inputs: { [entry.path]: entry.baseOid },
            outputs: { [entry.path]: postOid },
          });
        }
      }
    }

    if (newSteps.length > 0) {
      await writeBundleToNotes(
        repoDir,
        {
          v: 1,
          steps: newSteps.slice(0, MAX_CHAIN_STEPS),
          boundary: { baseBlobs: newBaseBlobs, headBlobs: newHeadBlobs },
        },
        notesRef,
      );
      sealedCount++;
    }
  }
  return sealedCount;
};
