import { applyRenameIdentifier, applyRenameIdentifierAsync } from "./renameOp.ts";
import { applyDeleteSpan, applyMoveSpan } from "./spanOps.ts";
import type { GrammarProvider, OpApplyResult, OpPrimitive, OpReject, RepoPath } from "./schema.ts";

export {
  ABSENT_BLOB,
  ABSENT_BLOB_OID,
  MAX_BUNDLE_BYTES,
  MAX_CHAIN_STEPS,
  MAX_RECIPE_CANDIDATES,
  MAX_RENAME_FILE_BYTES,
  MAX_RENAME_FILE_LINES,
  MAX_VERIFY_WALL_MS,
  blobOidSchema,
  canonicalizeBundleJson,
  deleteSpanOpSchema,
  isValidRepoPath,
  lineRangeSchema,
  moveSpanOpSchema,
  opBundleStepSchema,
  opBundleV1Schema,
  opPrimitiveSchema,
  parseOpBundle,
  reindentSchema,
  renameIdentifierOpSchema,
  renameTargetSchema,
  repoPathSchema,
  sortJsonKeys,
  type BlobOid,
  type DeleteSpanOp,
  type FileLineCorrespondence,
  type GrammarProvider,
  type LineMapping,
  type MoveSpanOp,
  type OpApplyResult,
  type OpBundleStep,
  type OpBundleV1,
  type OpPrimitive,
  type OpReject,
  type RenameIdentifierOp,
  type RenameTarget,
  type RepoPath,
  type VerifiedOpSummary,
} from "./schema.ts";

export {
  applyDeleteSpan,
  applyMoveSpan,
  isIndentationSignificant,
  splitLinesBytes,
} from "./spanOps.ts";

export {
  createWasmGrammarProvider,
  type WasmGrammarProviderOptions,
  opsLanguageForPath,
  resolveOpsGrammarsDir,
  type SupportedOpsLanguage,
} from "./grammars.ts";

export { applyRenameIdentifier, applyRenameIdentifierAsync } from "./renameOp.ts";

export {
  createRepoBlobStore,
  gitBlobOid,
  hashObjectWrite,
  readBlobsBatch,
  runGit,
  runGitChecked,
  type BlobStore,
  type GitCommandResult,
} from "./gitBlob.ts";

export {
  clearWipJournal,
  executeOpInWorktree,
  journalStepSchema,
  readWipJournal,
  readWipJournalRaw,
  resolveHeadCommitOid,
  resolveJournalPath,
  wipJournalSchema,
  writeWipJournal,
  type ExecuteOpOutcome,
  type ExecuteOpSuccess,
  type JournalStep,
  type WipJournal,
} from "./journal.ts";

export {
  verifyBundleBytes,
  verifyChain,
  type RejectedStepInfo,
  type ResidualTransition,
  type VerifiedStep,
  type VerifyChainInput,
  type VerifyChainOptions,
  type VerifyChainResult,
} from "./verify.ts";

export {
  EMPTY_TREE_OID,
  OPS_NOTES_REF,
  diffTreeRaw,
  getTreeBlobOids,
  listBundlesForInBlob,
  listBundlesForOutBlob,
  listRecipeBundlesForPath,
  readBundleFromNotes,
  readBundlesBatch,
  resolveFirstParentOid,
  resolveRefOid,
  sealWorktreeCommit,
  syncNotesWithRemote,
  unionMergeNotesRef,
  writeBundleToNotes,
  type SealResult,
  type TreeDiffEntry,
} from "./notesStore.ts";

export {
  rewriteOpsAfterCommits,
  stitchOpsForSpan,
  type RewriteCommitPair,
  type StitchOptions,
} from "./stitch.ts";

export {
  PURR_HOOK_NAMES,
  installPurrOpsHooks,
  resolveGitHooksDir,
  type InstallHooksOptions,
  type PurrHookName,
} from "./hooks.ts";

export {
  getWorktreeOpsStatus,
  serveMcpStdio,
  type McpServerOptions,
  type WorktreeOpsStatus,
} from "./mcp.ts";

/** Synchronous unified dispatcher for all operation primitives (requires warmed grammars for rename_id). */
export const applyOp = (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  op: OpPrimitive,
  grammars?: GrammarProvider,
): OpApplyResult | OpReject => {
  if (op.kind === "move_span") {
    return applyMoveSpan(inputs, op, grammars);
  }
  if (op.kind === "delete_span") {
    return applyDeleteSpan(inputs, op);
  }
  if (!grammars) {
    return { ok: false, reason: "GrammarProvider is required for rename_id" };
  }
  return applyRenameIdentifier(inputs, op, grammars);
};

/** Async unified dispatcher that warms needed grammars before applying an operation primitive. */
export const applyOpAsync = async (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  op: OpPrimitive,
  grammars?: GrammarProvider,
): Promise<OpApplyResult | OpReject> => {
  if (op.kind === "move_span") {
    if (op.reindent && grammars) {
      await grammars.warm([op.dstPath]);
    }
    return applyMoveSpan(inputs, op, grammars);
  }
  if (op.kind === "delete_span") {
    return applyDeleteSpan(inputs, op);
  }
  if (!grammars) {
    return { ok: false, reason: "GrammarProvider is required for rename_id" };
  }
  return applyRenameIdentifierAsync(inputs, op, grammars);
};
