import { applyOp } from "./index.ts";
import { gitBlobOid, type BlobStore } from "./gitBlob.ts";
import {
  ABSENT_BLOB_OID,
  MAX_BUNDLE_BYTES,
  MAX_CHAIN_STEPS,
  MAX_VERIFY_WALL_MS,
  parseOpBundle,
  type BlobOid,
  type FileLineCorrespondence,
  type GrammarProvider,
  type OpBundleStep,
  type OpBundleV1,
  type RepoPath,
  type VerifiedOpSummary,
} from "./schema.ts";

export interface VerifyChainInput {
  readonly baseBlobs: Readonly<Record<RepoPath, BlobOid>>;
  readonly headBlobs: Readonly<Record<RepoPath, BlobOid>>;
  readonly steps: readonly OpBundleStep[];
}

export interface VerifyChainOptions {
  readonly maxWallMs?: number;
  readonly maxSteps?: number;
}

export interface VerifiedStep {
  readonly index: number;
  readonly step: OpBundleStep;
  readonly lineMaps: readonly FileLineCorrespondence[];
  readonly summary: VerifiedOpSummary;
}

export interface ResidualTransition {
  readonly path: RepoPath;
  readonly beforeOid: BlobOid;
  readonly afterOid: BlobOid;
  readonly position: "leading" | "between" | "trailing" | "full_fallback";
  readonly afterStepIndex: number;
}

export interface RejectedStepInfo {
  readonly index: number;
  readonly reason: string;
}

export interface VerifyChainResult {
  readonly verified: boolean;
  readonly budgetExceeded?: string;
  readonly verifiedSteps: readonly VerifiedStep[];
  readonly rejectedSteps: readonly RejectedStepInfo[];
  readonly residuals: readonly ResidualTransition[];
}

const fullFallbackResiduals = (
  baseBlobs: Readonly<Record<RepoPath, BlobOid>>,
  headBlobs: Readonly<Record<RepoPath, BlobOid>>,
): ResidualTransition[] => {
  const allPaths = new Set([...Object.keys(baseBlobs), ...Object.keys(headBlobs)]);
  const out: ResidualTransition[] = [];
  for (const path of [...allPaths].toSorted()) {
    const beforeOid = baseBlobs[path] ?? ABSENT_BLOB_OID;
    const afterOid = headBlobs[path] ?? ABSENT_BLOB_OID;
    if (beforeOid !== afterOid) {
      out.push({
        path,
        beforeOid,
        afterOid,
        position: "full_fallback",
        afterStepIndex: -1,
      });
    }
  }
  return out;
};

const collectRenamePaths = (steps: readonly OpBundleStep[]): string[] => {
  const paths = new Set<string>();
  for (const step of steps) {
    if (step.op.kind === "rename_id") {
      for (const t of step.op.targets) paths.add(t.path);
    } else if (step.op.kind === "move_span" && step.op.reindent) {
      paths.add(step.op.dstPath);
    }
  }
  return [...paths];
};

const collectNeededOids = (steps: readonly OpBundleStep[]): BlobOid[] => {
  const oids = new Set<BlobOid>();
  for (const step of steps) {
    for (const oid of Object.values(step.inputs)) {
      if (oid !== ABSENT_BLOB_OID) oids.add(oid);
    }
  }
  return [...oids];
};

/**
 * Replays and cryptographically verifies an operation chain against actual Git blobs.
 * Never trusts recorded summaries or outputs; any tampering or budget breach fails closed
 * and isolates unverified transitions into `residuals`.
 */
export const verifyChain = async (
  input: VerifyChainInput,
  blobStore: BlobStore,
  grammars?: GrammarProvider,
  options?: VerifyChainOptions,
): Promise<VerifyChainResult> => {
  const maxSteps = options?.maxSteps ?? MAX_CHAIN_STEPS;
  const maxWallMs = options?.maxWallMs ?? MAX_VERIFY_WALL_MS;

  if (input.steps.length > maxSteps) {
    return {
      verified: false,
      budgetExceeded: `Chain length ${input.steps.length} exceeds MAX_CHAIN_STEPS (${maxSteps})`,
      verifiedSteps: [],
      rejectedSteps: [],
      residuals: fullFallbackResiduals(input.baseBlobs, input.headBlobs),
    };
  }

  // Pre-warm grammars and batch-read input blobs before timing the deterministic replay loop.
  if (grammars) {
    const renamePaths = collectRenamePaths(input.steps);
    if (renamePaths.length > 0) {
      await grammars.warm(renamePaths);
    }
  }
  const neededOids = collectNeededOids(input.steps);
  const blobCache = await blobStore.getBlobs(neededOids);

  const startedAt = performance.now();
  const currentBlobs: Record<RepoPath, BlobOid> = { ...input.baseBlobs };
  const verifiedSteps: VerifiedStep[] = [];
  const rejectedSteps: RejectedStepInfo[] = [];
  const residuals: ResidualTransition[] = [];
  let lastVerifiedIndex = -1;

  for (let i = 0; i < input.steps.length; i++) {
    if (performance.now() - startedAt > maxWallMs) {
      return {
        verified: false,
        budgetExceeded: `Verification exceeded MAX_VERIFY_WALL_MS (${maxWallMs}ms)`,
        verifiedSteps: [],
        rejectedSteps: [],
        residuals: fullFallbackResiduals(input.baseBlobs, input.headBlobs),
      };
    }

    const step = input.steps[i]!;
    const inputMap = new Map<RepoPath, Uint8Array | null>();
    let inputLoadError: string | null = null;

    for (const [path, declaredOid] of Object.entries(step.inputs).toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const bytes = declaredOid === ABSENT_BLOB_OID ? null : (blobCache.get(declaredOid) ?? null);
      if (declaredOid !== ABSENT_BLOB_OID && bytes === null) {
        inputLoadError = `Missing input blob ${declaredOid} for ${path}`;
        break;
      }
      const actualInOid = gitBlobOid(bytes);
      if (actualInOid !== declaredOid) {
        inputLoadError = `Input blob OID mismatch for ${path}: expected ${declaredOid}, got ${actualInOid}`;
        break;
      }
      inputMap.set(path, bytes);
    }

    if (inputLoadError) {
      rejectedSteps.push({ index: i, reason: inputLoadError });
      continue;
    }

    const applyResult = applyOp(inputMap, step.op, grammars);
    if (!applyResult.ok) {
      rejectedSteps.push({ index: i, reason: applyResult.reason });
      continue;
    }

    // Verify exact 1:1 path keys and exact SHA-1 OID equality on every output blob.
    const declaredOutKeys = Object.keys(step.outputs).toSorted();
    const computedOutKeys = [...applyResult.outputs.keys()].toSorted();
    if (
      declaredOutKeys.length !== computedOutKeys.length ||
      declaredOutKeys.some((k, idx) => k !== computedOutKeys[idx])
    ) {
      rejectedSteps.push({
        index: i,
        reason: "Declared output paths do not match deterministic operation outputs",
      });
      continue;
    }

    let outputMismatch: string | null = null;
    for (const path of computedOutKeys) {
      const computedBytes = applyResult.outputs.get(path) ?? null;
      const computedOutOid = gitBlobOid(computedBytes);
      if (computedOutOid !== step.outputs[path]) {
        outputMismatch = `Output blob OID mismatch for ${path}: expected ${step.outputs[path]}, computed ${computedOutOid}`;
        break;
      }
    }

    if (outputMismatch) {
      rejectedSteps.push({ index: i, reason: outputMismatch });
      continue;
    }

    // Step verified! Now isolate any unrecorded manual gap between currentBlobs and step.inputs.
    for (const [path, expectedInOid] of Object.entries(step.inputs).toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const currentOid = currentBlobs[path] ?? ABSENT_BLOB_OID;
      if (currentOid !== expectedInOid) {
        residuals.push({
          path,
          beforeOid: currentOid,
          afterOid: expectedInOid,
          position: lastVerifiedIndex === -1 ? "leading" : "between",
          afterStepIndex: lastVerifiedIndex,
        });
      }
    }

    for (const [path, outOid] of Object.entries(step.outputs)) {
      currentBlobs[path] = outOid;
    }

    verifiedSteps.push({
      index: i,
      step,
      lineMaps: applyResult.lineMaps,
      summary: applyResult.summary,
    });
    lastVerifiedIndex = i;
  }

  // Isolate any trailing or unverified differences between currentBlobs and headBlobs.
  const remainingPaths = new Set([...Object.keys(currentBlobs), ...Object.keys(input.headBlobs)]);
  for (const path of [...remainingPaths].toSorted()) {
    const curOid = currentBlobs[path] ?? ABSENT_BLOB_OID;
    const headOid = input.headBlobs[path] ?? ABSENT_BLOB_OID;
    if (curOid !== headOid) {
      residuals.push({
        path,
        beforeOid: curOid,
        afterOid: headOid,
        position: verifiedSteps.length === 0 ? "full_fallback" : "trailing",
        afterStepIndex: lastVerifiedIndex,
      });
    }
  }

  return {
    verified: rejectedSteps.length === 0,
    verifiedSteps,
    rejectedSteps,
    residuals,
  };
};

/** Parses an untrusted serialized OpBundleV1 payload (enforcing MAX_BUNDLE_BYTES) and verifies its chain. */
export const verifyBundleBytes = async (
  rawBundle: string | Uint8Array,
  blobStore: BlobStore,
  grammars?: GrammarProvider,
  options?: VerifyChainOptions & { fallbackBoundary?: OpBundleV1["boundary"] },
): Promise<VerifyChainResult> => {
  const byteLength =
    typeof rawBundle === "string"
      ? new TextEncoder().encode(rawBundle).byteLength
      : rawBundle.byteLength;
  if (byteLength > MAX_BUNDLE_BYTES) {
    const boundary = options?.fallbackBoundary ?? { baseBlobs: {}, headBlobs: {} };
    return {
      verified: false,
      budgetExceeded: `OpBundle size ${byteLength} exceeds MAX_BUNDLE_BYTES (${MAX_BUNDLE_BYTES})`,
      verifiedSteps: [],
      rejectedSteps: [],
      residuals: fullFallbackResiduals(boundary.baseBlobs, boundary.headBlobs),
    };
  }

  let bundle: OpBundleV1;
  try {
    bundle = parseOpBundle(rawBundle);
  } catch (err) {
    const boundary = options?.fallbackBoundary ?? { baseBlobs: {}, headBlobs: {} };
    return {
      verified: false,
      budgetExceeded: err instanceof Error ? err.message : "Invalid OpBundle payload",
      verifiedSteps: [],
      rejectedSteps: [],
      residuals: fullFallbackResiduals(boundary.baseBlobs, boundary.headBlobs),
    };
  }

  return verifyChain(
    {
      baseBlobs: bundle.boundary.baseBlobs,
      headBlobs: bundle.boundary.headBlobs,
      steps: bundle.steps,
    },
    blobStore,
    grammars,
    options,
  );
};
