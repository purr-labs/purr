import { createHash } from "node:crypto";

import type {
  FileStatus,
  LineMapHunk,
  LineMapPayload,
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
import { resolveGrammarsDir, resolveRuntimeWasm } from "./highlightWorker.ts";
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
  readonly commitResiduals: readonly ResidualTransition[];
  readonly residualFiles: readonly VerifiedOpStepFilePayload[];
  readonly residualAdditions: number;
  readonly residualDeletions: number;
  readonly budgetExceeded?: string;
}

let sharedGrammarPromise: Promise<GrammarProvider> | null = null;

/**
 * Same grammars directory and runtime WASM the highlighter uses (env, desktop sidecar `./grammars`, repo
 * `grammars/dist`), so ops verification works wherever highlighting does. A failed load is
 * not memoized: the next request retries instead of answering 500 for the server's lifetime.
 */
const getOpsGrammars = (): Promise<GrammarProvider> => {
  sharedGrammarPromise ??= Promise.resolve()
    .then(() =>
      createWasmGrammarProvider(resolveGrammarsDir(), {
        runtimeWasm: resolveRuntimeWasm(),
      }),
    )
    .catch((error: unknown) => {
      sharedGrammarPromise = null;
      throw error;
    });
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
      commitResiduals: [],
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
  const commitResiduals: ResidualTransition[] = [];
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
    commitResiduals.push(...res.residuals);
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
      commitResiduals.push(...res.residuals);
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
      commitResiduals: [],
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
    commitResiduals,
    ...resSummary,
  };
};

export const parseScopeArg = (raw: Scope | string | null | undefined): Scope => {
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
  isBlobPairReviewed?: (
    path: string,
    oldBlob: string | null,
    newBlob: string | null,
    stepId?: string,
  ) => boolean,
): ScopeOpsListPayload => {
  const steps: ScopeStepPayload[] = resolved.ops.map((op): VerifiedOpStepPayload => {
    const files = op.files.map((f) => ({
      ...f,
      reviewed: isBlobPairReviewed
        ? isBlobPairReviewed(f.path, f.oldBlob, f.newBlob, op.stepId)
        : f.reviewed,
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
      reviewed: isBlobPairReviewed
        ? isBlobPairReviewed(f.path, f.oldBlob, f.newBlob, "residual")
        : f.reviewed,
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
    isBlobPairReviewed?: (
      path: string,
      oldBlob: string | null,
      newBlob: string | null,
      stepId?: string,
    ) => boolean;
  },
): Promise<ScopeOpsListPayload> => {
  const internal = await resolveScopeOpsInternal(session, rawScope, options);
  return toScopeOpsListPayload(internal, options?.isBlobPairReviewed);
};

interface BlobGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: "same" | "git";
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: path-indexed blob graph derived from cached ResolvedScopeOps
const blobGraphMemo = new WeakMap<ResolvedScopeOps, Map<string, BlobGraphEdge[]>>();

const blobGraphOf = (resolvedOps: ResolvedScopeOps): Map<string, BlobGraphEdge[]> => {
  const cached = blobGraphMemo.get(resolvedOps);
  if (cached) return cached;
  const byPath = new Map<string, BlobGraphEdge[]>();
  const addBi = (path: string, a: string, b: string, kind: "same" | "git"): void => {
    if (a === b || a === ABSENT_BLOB_OID || b === ABSENT_BLOB_OID) return;
    let list = byPath.get(path);
    if (!list) {
      list = [];
      byPath.set(path, list);
    }
    list.push({ from: a, to: b, kind }, { from: b, to: a, kind });
  };

  for (const op of resolvedOps.ops) {
    if (op.opKind === "rename_id") {
      for (const [p, outOid] of Object.entries(op.step.outputs)) {
        const inOid = op.step.inputs[p];
        if (inOid && outOid) addBi(p, inOid, outOid, "same");
      }
    } else if (op.opKind === "move_span" && op.step.op.kind === "move_span") {
      if (op.step.op.srcPath === op.step.op.dstPath) {
        const p = op.step.op.srcPath;
        const inOid = op.step.inputs[p];
        const outOid = op.step.outputs[p];
        if (inOid && outOid) addBi(p, inOid, outOid, "git");
      }
    }
  }
  for (const r of [...resolvedOps.commitResiduals, ...resolvedOps.residuals]) {
    addBi(r.path, r.beforeOid, r.afterOid, "git");
  }
  blobGraphMemo.set(resolvedOps, byPath);
  return byPath;
};

const applyHunksToLine = (hunks: readonly LineMapHunk[], line: number): number | null => {
  let delta = 0;
  for (const h of hunks) {
    if (h.fromCount === 0) {
      if (line <= h.fromStart) return line + delta;
    } else {
      if (line < h.fromStart) return line + delta;
      if (line < h.fromStart + h.fromCount) return null;
    }
    delta += h.toCount - h.fromCount;
  }
  return line + delta;
};

const pairsToLineMapPayload = (
  fromCountTotal: number,
  toCountTotal: number,
  pairs: readonly { fromLine: number; toLine: number }[],
): LineMapPayload => {
  const hunks: LineMapHunk[] = [];
  let prevFrom = 0;
  let prevTo = 0;
  for (const p of pairs) {
    const fCount = p.fromLine - prevFrom - 1;
    const tCount = p.toLine - prevTo - 1;
    if (fCount > 0 || tCount > 0) {
      hunks.push({
        fromStart: fCount === 0 ? prevFrom : prevFrom + 1,
        fromCount: fCount,
        toStart: tCount === 0 ? prevTo : prevTo + 1,
        toCount: tCount,
      });
    }
    prevFrom = p.fromLine;
    prevTo = p.toLine;
  }
  const tailFrom = fromCountTotal - prevFrom;
  const tailTo = toCountTotal - prevTo;
  if (tailFrom > 0 || tailTo > 0) {
    hunks.push({
      fromStart: tailFrom === 0 ? prevFrom : prevFrom + 1,
      fromCount: tailFrom,
      toStart: tailTo === 0 ? prevTo : prevTo + 1,
      toCount: tailTo,
    });
  }
  return hunks.length === 0 ? { status: "same", hunks: [] } : { status: "mapped", hunks };
};

/**
 * Resolves a composite `LineMapPayload` across verified `RenameIdentifier`
 * steps (and surrounding residuals) when `fromBlob` -> `toBlob` spans at least
 * one `rename_id` transition. Returns `null` to defer to standard `git.lineMapBlobs`.
 */
export const resolveOpBlobLineMap = async (
  session: Session,
  fromBlob: string,
  toBlob: string,
  path: string | undefined,
  forcedText = false,
): Promise<LineMapPayload | null> => {
  if (!path || fromBlob === "absent" || toBlob === "absent") return null;
  if (fromBlob === toBlob) return { status: "same", hunks: [] };

  const opsRef = await resolveRefOid(session.dir, OPS_NOTES_REF).catch(() => null);
  if (!opsRef) return null;

  let resolvedOps: ResolvedScopeOps;
  try {
    resolvedOps = await resolveScopeOpsInternal(session, { kind: "head" });
  } catch {
    return null;
  }

  const edges = blobGraphOf(resolvedOps).get(path);
  if (!edges || edges.length === 0) return null;

  const adj = new Map<string, BlobGraphEdge[]>();
  for (const e of edges) {
    let list = adj.get(e.from);
    if (!list) {
      list = [];
      adj.set(e.from, list);
    }
    list.push(e);
  }
  if (!adj.has(fromBlob) || !adj.has(toBlob)) return null;

  const parentEdge = new Map<string, BlobGraphEdge | null>();
  parentEdge.set(fromBlob, null);
  const queue: string[] = [fromBlob];
  let found = false;
  while (queue.length > 0 && !found) {
    const cur = queue.shift()!;
    for (const e of adj.get(cur) ?? []) {
      if (parentEdge.has(e.to)) continue;
      parentEdge.set(e.to, e);
      if (e.to === toBlob) {
        found = true;
        break;
      }
      queue.push(e.to);
    }
  }
  if (!found) return null;

  const chain: BlobGraphEdge[] = [];
  let cursor = toBlob;
  while (cursor !== fromBlob) {
    const e = parentEdge.get(cursor);
    if (!e) return null;
    chain.push(e);
    cursor = e.from;
  }
  chain.reverse();

  // Only intercept when at least one `rename_id` edge participates; pure git transitions
  // already behave identically through `git.lineMapBlobs(fromBlob, toBlob)`.
  if (!chain.some((e) => e.kind === "same")) return null;

  const gitHops = chain.filter((e) => e.kind === "git");
  if (gitHops.length === 0) {
    return { status: "same", hunks: [] };
  }
  if (gitHops.length === 1) {
    const hop = gitHops[0]!;
    return git.lineMapBlobs(hop.from, hop.to, session.dir, forcedText);
  }

  const hopMaps = await Promise.all(
    gitHops.map((hop) => git.lineMapBlobs(hop.from, hop.to, session.dir, forcedText)),
  );
  for (const hm of hopMaps) {
    if (hm.status === "absent") return { status: "absent", hunks: [] };
  }

  const blobStore = createRepoBlobStore(session.dir);
  const endpoints = await blobStore.getBlobs([fromBlob, toBlob]);
  const fromBytes = endpoints.get(fromBlob);
  const toBytes = endpoints.get(toBlob);
  if (!fromBytes || !toBytes) return null;

  const fromCount = splitLinesBytes(fromBytes).length;
  const toCount = splitLinesBytes(toBytes).length;
  const pairs: { fromLine: number; toLine: number }[] = [];

  for (let line = 1; line <= fromCount; line++) {
    let cur: number | null = line;
    for (const hm of hopMaps) {
      if (hm.status === "same") continue;
      cur = applyHunksToLine(hm.hunks, cur);
      if (cur === null) break;
    }
    if (cur !== null && cur >= 1 && cur <= toCount) {
      pairs.push({ fromLine: line, toLine: cur });
    }
  }

  return pairsToLineMapPayload(fromCount, toCount, pairs);
};
