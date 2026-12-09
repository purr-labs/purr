import { createHash } from "node:crypto";

import type {
  FileStatus,
  ResidualStepPayload,
  ScopeOpsListPayload,
  ScopeStepPayload,
  VerifiedOpKind,
  VerifiedOpStepFilePayload,
  VerifiedOpStepPayload,
} from "@purr/api-types";
import {
  ABSENT_BLOB_OID,
  OPS_NOTES_REF,
  createRepoBlobStore,
  createWasmGrammarProvider,
  diffTreeRaw,
  resolveFirstParentOid,
  resolveRefOid,
  splitLinesBytes,
  stitchOpsForSpan,
  type BlobOid,
  type BlobStore,
  type FileLineCorrespondence,
  type GrammarProvider,
  type OpBundleStep,
  type OpPrimitive,
  type RepoPath,
  type ResidualTransition,
  type TreeDiffEntry,
  type VerifiedOpSummary,
} from "@purr/ops";
import { formatScope, parseScope, type Scope } from "@purr/scope";

import {
  createCache,
  createWeakOwnerMemo,
  ownerOf,
  type Cache,
  type SessionOwner,
} from "./cache.ts";
import * as git from "./git.ts";
import { parseSinceScope } from "./range.ts";
import { BadRequest } from "./scope.ts";
import {
  createScopeDeps,
  ensureScope,
  type ResolvedScope,
  type ScopeDeps,
} from "./scopeResolver.ts";
import type { Session } from "./review.ts";

export interface ResolvedVerifiedOp {
  readonly stepId: string;
  readonly opKind: VerifiedOpKind;
  readonly title: string;
  readonly commitOid: string | null;
  readonly superseded: boolean;
  readonly step: OpBundleStep;
  readonly lineMaps: readonly FileLineCorrespondence[];
  readonly summary: VerifiedOpSummary;
  readonly files: readonly VerifiedOpStepFilePayload[];
  readonly additions: number;
  readonly deletions: number;
}

export interface ResolvedScopeOps {
  readonly scope: string;
  readonly base: string;
  readonly head: string;
  readonly opsRefOid: string | null;
  readonly ops: readonly ResolvedVerifiedOp[];
  readonly residuals: readonly ResidualTransition[];
  readonly residualFiles: readonly VerifiedOpStepFilePayload[];
  readonly residualAdditions: number;
  readonly residualDeletions: number;
  readonly budgetExceeded?: string;
}

let sharedGrammarPromise: Promise<GrammarProvider> | null = null;

const getOpsGrammars = (): Promise<GrammarProvider> => {
  sharedGrammarPromise ??= createWasmGrammarProvider();
  return sharedGrammarPromise;
};

const opsCacheOf = createWeakOwnerMemo<SessionOwner, Cache<string, ResolvedScopeOps>>((owner) =>
  createCache<string, ResolvedScopeOps>(
    {
      name: "ops-scope-resolution",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 256,
    },
    { account: owner.account, scope: owner.scope },
    (key) => key,
  ),
);

const stepIdFor = (step: OpBundleStep, commitOid: string | null, occurrence: number): string => {
  const hash = createHash("sha1")
    .update(
      `${commitOid ?? ""}\0${step.op.kind}\0${JSON.stringify(step.inputs)}\0${JSON.stringify(step.outputs)}\0${occurrence}`,
    )
    .digest("hex")
    .slice(0, 10);
  return `op-${occurrence + 1}-${hash}`;
};

const titleForOp = (op: OpPrimitive, summary: VerifiedOpSummary): string => {
  if (op.kind === "rename_id") {
    return `Rename ${op.oldName} → ${op.newName}`;
  }
  if (op.kind === "move_span") {
    const label = summary.symbolHint ?? `${op.srcPath}:${op.srcRange[0]}–${op.srcRange[1]}`;
    return `Move ${label} → ${op.dstPath}`;
  }
  if (op.deleteFile) {
    return `Delete ${op.path}`;
  }
  return `Delete ${op.path}:${op.range[0]}–${op.range[1]}`;
};

const statusForOids = (oldOid: BlobOid, newOid: BlobOid): FileStatus => {
  if (oldOid === ABSENT_BLOB_OID) return "added";
  if (newOid === ABSENT_BLOB_OID) return "removed";
  return "modified";
};

const buildOpFiles = (
  step: OpBundleStep,
  lineMaps: readonly FileLineCorrespondence[],
  summary: VerifiedOpSummary,
): { files: VerifiedOpStepFilePayload[]; additions: number; deletions: number } => {
  const op = step.op;
  const allPaths = new Set<RepoPath>([...Object.keys(step.inputs), ...Object.keys(step.outputs)]);
  const files: VerifiedOpStepFilePayload[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const path of [...allPaths].toSorted()) {
    const oldOid = step.inputs[path] ?? ABSENT_BLOB_OID;
    const newOid = step.outputs[path] ?? ABSENT_BLOB_OID;
    if (oldOid === newOid) continue;

    let additions = 0;
    let deletions = 0;
    if (op.kind === "rename_id") {
      const map = lineMaps.find((m) => m.dstPath === path);
      const renamedCount = map ? map.pairs.filter((p) => p.kind === "renamed").length : 0;
      additions = renamedCount;
      deletions = renamedCount;
    } else if (op.kind === "delete_span") {
      deletions = summary.linesDeleted ?? op.range[1] - op.range[0] + 1;
    } else {
      const moved = summary.linesMoved ?? op.srcRange[1] - op.srcRange[0] + 1;
      if (op.srcPath === op.dstPath) {
        additions = moved;
        deletions = moved;
      } else if (path === op.srcPath) {
        deletions = moved;
      } else if (path === op.dstPath) {
        additions = moved;
      }
    }

    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({
      path,
      oldPath: oldOid === ABSENT_BLOB_OID ? null : path,
      status: statusForOids(oldOid, newOid),
      oldBlob: oldOid === ABSENT_BLOB_OID ? null : oldOid,
      newBlob: newOid === ABSENT_BLOB_OID ? null : newOid,
      additions,
      deletions,
      reviewed: false,
    });
  }

  return { files, additions: totalAdditions, deletions: totalDeletions };
};

const countChangedLinesRough = (
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null,
): {
  additions: number;
  deletions: number;
} => {
  const oldLines = oldBytes ? splitLinesBytes(oldBytes).length : 0;
  const newLines = newBytes ? splitLinesBytes(newBytes).length : 0;
  if (oldBytes === null) return { additions: newLines, deletions: 0 };
  if (newBytes === null) return { additions: 0, deletions: oldLines };

  // Count non-matching lines using a lightweight LCS / multiset upper bound when sizes differ.
  const dec = new TextDecoder();
  const aLines = dec.decode(oldBytes).split("\n");
  const bLines = dec.decode(newBytes).split("\n");
  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    deletions: Math.max(0, aLines.length - prefix - suffix),
    additions: Math.max(0, bLines.length - prefix - suffix),
  };
};

const constituentCommitsOfScope = async (
  session: Session,
  resolved: ResolvedScope,
): Promise<string[]> => {
  if (resolved.scope.kind === "commit") {
    return [resolved.scope.oid];
  }
  if (resolved.baseline === "exact") {
    const chain = await git.chainLog(resolved.left, resolved.right, session.dir);
    if (chain) return chain.map((c) => c.oid);
  }
  const prCommits = session.pr.commits.map((c) => c.oid);
  if (resolved.scope.kind === "head") {
    return prCommits;
  }
  if (resolved.scope.kind === "range") {
    const fromIdx = prCommits.indexOf(resolved.scope.from);
    const toIdx = prCommits.indexOf(resolved.scope.to);
    if (fromIdx !== -1 && toIdx !== -1 && fromIdx <= toIdx) {
      return prCommits.slice(fromIdx, toIdx + 1);
    }
  }
  if (resolved.scope.kind === "since") {
    const sinceIdx = prCommits.indexOf(resolved.scope.oid);
    if (sinceIdx !== -1) {
      return prCommits.slice(sinceIdx + 1);
    }
  }
  return [];
};

const computeSupersededIndices = (
  collected: readonly { step: OpBundleStep }[],
  scopeDiffMap: ReadonlyMap<RepoPath, TreeDiffEntry>,
  isMultiCommit: boolean,
): Set<number> => {
  const superseded = new Set<number>();
  if (!isMultiCommit || collected.length === 0) return superseded;

  // 1. Any step whose touched paths all have zero net delta in (scope.base, scope.head) is superseded.
  for (let i = 0; i < collected.length; i++) {
    const step = collected[i]!.step;
    const touched = new Set<RepoPath>([...Object.keys(step.inputs), ...Object.keys(step.outputs)]);
    if (touched.size === 0) continue;
    let allNetZero = true;
    for (const p of touched) {
      const net = scopeDiffMap.get(p);
      if (net && net.baseOid !== net.headOid) {
        allNetZero = false;
        break;
      }
    }
    if (allNetZero) superseded.add(i);
  }

  // 2. Any contiguous single-path (or multi-path) op sub-chain [a..b] where outputs_b[p] === inputs_a[p]
  //    for all touched paths cancelled itself out completely (even if a later commit edited other lines).
  for (let a = 0; a < collected.length; a++) {
    if (superseded.has(a)) continue;
    const stepA = collected[a]!.step;
    const startBlobs: Record<RepoPath, BlobOid> = { ...stepA.inputs };
    const currentBlobs: Record<RepoPath, BlobOid> = { ...stepA.outputs };
    for (let b = a + 1; b < collected.length; b++) {
      const stepB = collected[b]!.step;
      for (const [p, inOid] of Object.entries(stepB.inputs)) {
        if (startBlobs[p] === undefined) startBlobs[p] = inOid;
      }
      for (const [p, outOid] of Object.entries(stepB.outputs)) {
        currentBlobs[p] = outOid;
      }
      const paths = Object.keys(startBlobs);
      if (paths.length > 0 && paths.every((p) => currentBlobs[p] === startBlobs[p])) {
        for (let k = a; k <= b; k++) superseded.add(k);
        break;
      }
    }
  }

  return superseded;
};

const buildResidualSummary = async (
  residuals: readonly ResidualTransition[],
  scopeDiffMap: ReadonlyMap<RepoPath, TreeDiffEntry>,
  blobStore: BlobStore,
  base: string,
  head: string,
): Promise<{
  residualFiles: VerifiedOpStepFilePayload[];
  residualAdditions: number;
  residualDeletions: number;
}> => {
  if (residuals.length === 0) {
    return { residualFiles: [], residualAdditions: 0, residualDeletions: 0 };
  }
  const paths = new Set<RepoPath>();
  const oidsToLoad = new Set<BlobOid>();
  for (const r of residuals) {
    paths.add(r.path);
    if (r.beforeOid !== ABSENT_BLOB_OID) oidsToLoad.add(r.beforeOid);
    if (r.afterOid !== ABSENT_BLOB_OID) oidsToLoad.add(r.afterOid);
  }
  const blobs = await blobStore.getBlobs([...oidsToLoad]);

  const residualFiles: VerifiedOpStepFilePayload[] = [];
  let residualAdditions = 0;
  let residualDeletions = 0;

  for (const path of [...paths].toSorted()) {
    const pathResiduals = residuals.filter((r) => r.path === path);
    let fileAdd = 0;
    let fileDel = 0;
    for (const r of pathResiduals) {
      const oldBytes = r.beforeOid === ABSENT_BLOB_OID ? null : (blobs.get(r.beforeOid) ?? null);
      const newBytes = r.afterOid === ABSENT_BLOB_OID ? null : (blobs.get(r.afterOid) ?? null);
      const counts = countChangedLinesRough(oldBytes, newBytes);
      fileAdd += counts.additions;
      fileDel += counts.deletions;
    }
    const net = scopeDiffMap.get(path);
    const oldOid = net?.baseOid ?? pathResiduals[0]!.beforeOid;
    const newOid = net?.headOid ?? pathResiduals[pathResiduals.length - 1]!.afterOid;
    residualAdditions += fileAdd;
    residualDeletions += fileDel;
    residualFiles.push({
      path,
      oldPath: oldOid === ABSENT_BLOB_OID ? null : path,
      status: statusForOids(oldOid, newOid),
      oldBlob: oldOid === ABSENT_BLOB_OID ? null : oldOid,
      newBlob: newOid === ABSENT_BLOB_OID ? null : newOid,
      additions: fileAdd,
      deletions: fileDel,
      reviewed: false,
    });
  }

  void base;
  void head;
  return { residualFiles, residualAdditions, residualDeletions };
};

const computeScopeOps = async (
  session: Session,
  resolved: ResolvedScope,
): Promise<ResolvedScopeOps> => {
  const scopeStr = formatScope(resolved.scope);
  const opsRefOid = await resolveRefOid(session.dir, OPS_NOTES_REF);
  const scopeDiff = await diffTreeRaw(session.dir, resolved.left, resolved.right);
  const scopeDiffMap = new Map<RepoPath, TreeDiffEntry>(scopeDiff.map((d) => [d.path, d]));
  const blobStore = createRepoBlobStore(session.dir);

  if (!opsRefOid) {
    const fallbackResiduals: ResidualTransition[] = scopeDiff.map((d) => ({
      path: d.path,
      beforeOid: d.baseOid,
      afterOid: d.headOid,
      position: "full_fallback",
      afterStepIndex: -1,
    }));
    const resSummary = await buildResidualSummary(
      fallbackResiduals,
      scopeDiffMap,
      blobStore,
      resolved.left,
      resolved.right,
    );
    return {
      scope: scopeStr,
      base: resolved.left,
      head: resolved.right,
      opsRefOid: null,
      ops: [],
      residuals: fallbackResiduals,
      ...resSummary,
    };
  }

  const grammars = await getOpsGrammars();
  const commits = await constituentCommitsOfScope(session, resolved);
  const isMultiCommit = commits.length > 1;

  interface CollectedRawStep {
    commitOid: string | null;
    step: OpBundleStep;
    lineMaps: readonly FileLineCorrespondence[];
    summary: VerifiedOpSummary;
  }

  const collected: CollectedRawStep[] = [];
  const allResiduals: ResidualTransition[] = [];
  let budgetExceeded: string | undefined;

  if (commits.length === 1) {
    const res = await stitchOpsForSpan(
      session.dir,
      resolved.left,
      resolved.right,
      blobStore,
      grammars,
    );
    budgetExceeded = res.budgetExceeded;
    for (const v of res.verifiedSteps) {
      collected.push({
        commitOid: commits[0]!,
        step: v.step,
        lineMaps: v.lineMaps,
        summary: v.summary,
      });
    }
    allResiduals.push(...res.residuals);
  } else if (commits.length > 1) {
    for (const commitOid of commits) {
      const parent = await resolveFirstParentOid(session.dir, commitOid);
      const res = await stitchOpsForSpan(session.dir, parent, commitOid, blobStore, grammars);
      if (res.budgetExceeded) {
        budgetExceeded = res.budgetExceeded;
        break;
      }
      for (const v of res.verifiedSteps) {
        collected.push({
          commitOid,
          step: v.step,
          lineMaps: v.lineMaps,
          summary: v.summary,
        });
      }
    }
    // Also check span-level stitch when per-commit found nothing (e.g., squashed span) and isolate net residuals.
    if (collected.length === 0 && scopeDiff.length > 0 && !budgetExceeded) {
      const spanRes = await stitchOpsForSpan(
        session.dir,
        resolved.left,
        resolved.right,
        blobStore,
        grammars,
      );
      budgetExceeded = spanRes.budgetExceeded;
      for (const v of spanRes.verifiedSteps) {
        collected.push({
          commitOid: null,
          step: v.step,
          lineMaps: v.lineMaps,
          summary: v.summary,
        });
      }
      allResiduals.push(...spanRes.residuals);
    } else if (!budgetExceeded) {
      // Compute net residuals across (resolved.left -> resolved.right) accounting for verified ops.
      const spanVerification = await stitchOpsForSpan(
        session.dir,
        resolved.left,
        resolved.right,
        blobStore,
        grammars,
      );
      if (spanVerification.budgetExceeded) {
        budgetExceeded = spanVerification.budgetExceeded;
      } else {
        allResiduals.push(...spanVerification.residuals);
      }
    }
  } else {
    const spanRes = await stitchOpsForSpan(
      session.dir,
      resolved.left,
      resolved.right,
      blobStore,
      grammars,
    );
    budgetExceeded = spanRes.budgetExceeded;
    for (const v of spanRes.verifiedSteps) {
      collected.push({
        commitOid: null,
        step: v.step,
        lineMaps: v.lineMaps,
        summary: v.summary,
      });
    }
    allResiduals.push(...spanRes.residuals);
  }

  if (budgetExceeded) {
    const fallbackResiduals: ResidualTransition[] = scopeDiff.map((d) => ({
      path: d.path,
      beforeOid: d.baseOid,
      afterOid: d.headOid,
      position: "full_fallback",
      afterStepIndex: -1,
    }));
    const resSummary = await buildResidualSummary(
      fallbackResiduals,
      scopeDiffMap,
      blobStore,
      resolved.left,
      resolved.right,
    );
    return {
      scope: scopeStr,
      base: resolved.left,
      head: resolved.right,
      opsRefOid,
      ops: [],
      residuals: fallbackResiduals,
      ...resSummary,
      budgetExceeded,
    };
  }

  const supersededIndices = computeSupersededIndices(collected, scopeDiffMap, isMultiCommit);
  const ops: ResolvedVerifiedOp[] = collected.map((entry, idx) => {
    const { files, additions, deletions } = buildOpFiles(entry.step, entry.lineMaps, entry.summary);
    return {
      stepId: stepIdFor(entry.step, entry.commitOid, idx),
      opKind: entry.step.op.kind,
      title: titleForOp(entry.step.op, entry.summary),
      commitOid: entry.commitOid,
      superseded: supersededIndices.has(idx),
      step: entry.step,
      lineMaps: entry.lineMaps,
      summary: entry.summary,
      files,
      additions,
      deletions,
    };
  });

  const resSummary = await buildResidualSummary(
    allResiduals,
    scopeDiffMap,
    blobStore,
    resolved.left,
    resolved.right,
  );

  return {
    scope: scopeStr,
    base: resolved.left,
    head: resolved.right,
    opsRefOid,
    ops,
    residuals: allResiduals,
    ...resSummary,
  };
};

const parseScopeArg = (raw: Scope | string | null | undefined): Scope => {
  if (raw === null || raw === undefined || raw === "") return { kind: "head" };
  if (typeof raw !== "string") return raw;
  const parsed = parseScope(raw);
  if (parsed) return parsed;
  const since = parseSinceScope(raw);
  if (since !== null) return { kind: "since", oid: since };
  if (raw.startsWith("since:")) throw new BadRequest("since scope must be since:<hex oid>");
  if (raw.includes("..")) {
    throw new BadRequest("commit range must be two full 40-hex oids as from..to");
  }
  throw new BadRequest("commit must name a commit of this pull request");
};

const defaultScopeDepsOf = (session: Session): ScopeDeps =>
  session.deps?.scopeDeps ??
  createScopeDeps({
    connectivity: session.deps?.connectivity,
    account: session.account,
    scope: ownerOf(session).scope,
  });

/**
 * Resolves and caches verified proof-carrying operations and residual transitions
 * for any `Scope` (`head`, `commit`, `range`, `since`) in a shared account-surviving cache.
 */
export const resolveScopeOpsInternal = async (
  session: Session,
  rawScope?: Scope | string | null,
  options?: { onCompute?: () => void },
): Promise<ResolvedScopeOps> => {
  const scopeObj = parseScopeArg(rawScope);
  const resolved = await ensureScope(session, scopeObj, defaultScopeDepsOf(session));
  const opsRefOid = await resolveRefOid(session.dir, OPS_NOTES_REF);
  const cacheKey = `${session.dir}\0${resolved.left}\0${resolved.right}\0${opsRefOid ?? "none"}\0${formatScope(resolved.scope)}`;
  const cache = opsCacheOf(ownerOf(session));

  const answer = await cache.get(
    cacheKey,
    async () => {
      options?.onCompute?.();
      const value = await computeScopeOps(session, resolved);
      return { kind: "ok", value };
    },
    { account: ownerOf(session).account },
  );
  return answer.value;
};

/** Converts an internal ResolvedScopeOps into the wire `ScopeOpsListPayload` (hydrating reviewed status from marks). */
export const toScopeOpsListPayload = (
  resolved: ResolvedScopeOps,
  isBlobPairReviewed?: (path: string, oldBlob: string | null, newBlob: string | null) => boolean,
): ScopeOpsListPayload => {
  const steps: ScopeStepPayload[] = resolved.ops.map((op): VerifiedOpStepPayload => {
    const files = op.files.map((f) => ({
      ...f,
      reviewed: isBlobPairReviewed ? isBlobPairReviewed(f.path, f.oldBlob, f.newBlob) : f.reviewed,
    }));
    const reviewedCount = files.filter((f) => f.reviewed).length;
    return {
      kind: "op",
      stepId: op.stepId,
      opKind: op.opKind,
      title: op.title,
      commitOid: op.commitOid,
      superseded: op.superseded,
      additions: op.additions,
      deletions: op.deletions,
      ...(op.summary.sitesRenamed !== undefined ? { sitesRenamed: op.summary.sitesRenamed } : {}),
      ...(op.summary.preExistingTargetCount !== undefined
        ? { preExistingTargetCount: op.summary.preExistingTargetCount }
        : {}),
      files,
      fileCount: files.length,
      reviewedCount,
    };
  });

  const hasResidual = resolved.residualFiles.length > 0;
  if (hasResidual) {
    const files = resolved.residualFiles.map((f) => ({
      ...f,
      reviewed: isBlobPairReviewed ? isBlobPairReviewed(f.path, f.oldBlob, f.newBlob) : f.reviewed,
    }));
    const residualStep: ResidualStepPayload = {
      kind: "residual",
      stepId: "residual",
      title: "Residual changes",
      additions: resolved.residualAdditions,
      deletions: resolved.residualDeletions,
      files,
      fileCount: files.length,
      reviewedCount: files.filter((f) => f.reviewed).length,
    };
    steps.push(residualStep);
  }

  return {
    scope: resolved.scope,
    base: resolved.base,
    head: resolved.head,
    steps,
    verifiedOpsCount: resolved.ops.length,
    hasResidual,
    ...(resolved.budgetExceeded ? { budgetExceeded: resolved.budgetExceeded } : {}),
  };
};

/** Public Task 6 entry point returning the wire `ScopeOpsListPayload` for any scope. */
export const resolveScopeOps = async (
  session: Session,
  rawScope?: Scope | string | null,
  options?: {
    onCompute?: () => void;
    isBlobPairReviewed?: (path: string, oldBlob: string | null, newBlob: string | null) => boolean;
  },
): Promise<ScopeOpsListPayload> => {
  const internal = await resolveScopeOpsInternal(session, rawScope, options);
  return toScopeOpsListPayload(internal, options?.isBlobPairReviewed);
};
