import { z } from "zod";
import type { Tree } from "web-tree-sitter";

/** Sentinel value representing an absent/deleted file in operation input/output maps. */
export const ABSENT_BLOB = null;

/** 40-zero Git OID representing an absent/deleted file in OpBundle records. */
export const ABSENT_BLOB_OID = "0000000000000000000000000000000000000000";

/** Maximum serialized OpBundle size (512 KB, Spec §9.1). */
export const MAX_BUNDLE_BYTES = 512 * 1024;

/** Maximum operation chain length per comparison (Spec §9.1). */
export const MAX_CHAIN_STEPS = 64;

/** Maximum wall-clock budget per scope verification in milliseconds (Spec §9.1). */
export const MAX_VERIFY_WALL_MS = 150;

/** Maximum recent recipe candidates tested per missed path (Spec §6.3). */
export const MAX_RECIPE_CANDIDATES = 8;

/** Maximum file byte size eligible for AST rename (fail-closed safety cap). */
export const MAX_RENAME_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum file line count eligible for AST rename (fail-closed safety cap). */
export const MAX_RENAME_FILE_LINES = 25_000;

export type RepoPath = string;
export type BlobOid = string;

/** Validates a safe repository-relative POSIX path (rejects traversal, leading /, .git/, NUL, backslash). */
export const isValidRepoPath = (value: string): boolean => {
  if (value.length === 0 || value.includes("\0") || value.includes("\\")) {
    return false;
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    return false;
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
    if (seg.toLowerCase() === ".git") {
      return false;
    }
  }
  return true;
};

export const repoPathSchema = z
  .string()
  .min(1)
  .refine(isValidRepoPath, "Invalid repository-relative path");

export const blobOidSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, "Expected 40-character lowercase hex Git blob OID");

export const lineRangeSchema = z
  .tuple([z.number().int().min(1), z.number().int().min(1)])
  .refine(([start, end]) => start <= end, "Line range start must be <= end");

export const reindentSchema = z.object({
  stripPrefix: z.string().regex(/^[ \t]*$/, "stripPrefix must contain only ASCII spaces and tabs"),
  addPrefix: z.string().regex(/^[ \t]*$/, "addPrefix must contain only ASCII spaces and tabs"),
});

export const renameTargetSchema = z.object({
  path: repoPathSchema,
  range: lineRangeSchema.optional(),
});

export const renameIdentifierOpSchema = z
  .object({
    kind: z.literal("rename_id"),
    oldName: z.string().min(1),
    newName: z.string().min(1),
    targets: z.array(renameTargetSchema).min(1),
  })
  .refine((op) => op.oldName !== op.newName, "oldName and newName must differ");

export const moveSpanOpSchema = z
  .object({
    kind: z.literal("move_span"),
    srcPath: repoPathSchema,
    srcRange: lineRangeSchema,
    dstPath: repoPathSchema,
    dstInsertLine: z.number().int().min(1),
    reindent: reindentSchema.optional(),
    deleteEmptySrc: z.boolean().optional(),
    symbolHint: z.string().optional(),
  })
  .refine((op) => {
    if (op.srcPath !== op.dstPath) return true;
    const [start, end] = op.srcRange;
    return op.dstInsertLine < start || op.dstInsertLine > end + 1;
  }, "Intra-file move dstInsertLine must not fall inside [srcStartLine, srcEndLine + 1]");

export const deleteSpanOpSchema = z.object({
  kind: z.literal("delete_span"),
  path: repoPathSchema,
  range: lineRangeSchema,
  deleteFile: z.boolean().optional(),
});

export const opPrimitiveSchema = z.discriminatedUnion("kind", [
  renameIdentifierOpSchema,
  moveSpanOpSchema,
  deleteSpanOpSchema,
]);

export type RenameTarget = z.infer<typeof renameTargetSchema>;
export type RenameIdentifierOp = z.infer<typeof renameIdentifierOpSchema>;
export type MoveSpanOp = z.infer<typeof moveSpanOpSchema>;
export type DeleteSpanOp = z.infer<typeof deleteSpanOpSchema>;
export type OpPrimitive = z.infer<typeof opPrimitiveSchema>;

export const opBundleStepSchema = z.object({
  op: opPrimitiveSchema,
  inputs: z.record(repoPathSchema, blobOidSchema),
  outputs: z.record(repoPathSchema, blobOidSchema),
});

export const opBundleV1Schema = z.object({
  v: z.literal(1),
  steps: z.array(opBundleStepSchema).max(MAX_CHAIN_STEPS),
  boundary: z.object({
    baseBlobs: z.record(repoPathSchema, blobOidSchema),
    headBlobs: z.record(repoPathSchema, blobOidSchema),
  }),
});

export type OpBundleStep = z.infer<typeof opBundleStepSchema>;
export type OpBundleV1 = z.infer<typeof opBundleV1Schema>;

export interface LineMapping {
  readonly srcLine: number;
  readonly dstLine: number;
  readonly kind: "preserved" | "moved" | "renamed";
}

export interface FileLineCorrespondence {
  readonly srcPath: RepoPath;
  readonly dstPath: RepoPath;
  readonly pairs: readonly LineMapping[];
}

export interface VerifiedOpSummary {
  readonly kind: OpPrimitive["kind"];
  readonly filesTouched: number;
  readonly linesMoved?: number;
  readonly linesDeleted?: number;
  readonly sitesRenamed?: number;
  readonly preExistingTargetCount?: number;
  readonly symbolHint?: string;
}

export interface OpApplyResult {
  readonly ok: true;
  readonly outputs: Map<RepoPath, Uint8Array | null>;
  readonly lineMaps: readonly FileLineCorrespondence[];
  readonly summary: VerifiedOpSummary;
}

export interface OpReject {
  readonly ok: false;
  readonly reason: string;
}

export interface GrammarProvider {
  languageForPath(path: string): string | null;
  identifierNodeTypes(language: string): ReadonlySet<string> | null;
  reservedKeywords?(language: string): ReadonlySet<string> | null;
  parse(path: string, source: string): Tree | null;
  warm(paths: readonly string[]): Promise<void>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Recursively sorts object keys so canonical JSON hashing is deterministic. */
export const sortJsonKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [key, child] of entries) {
      if (child !== undefined) {
        sorted[key] = sortJsonKeys(child);
      }
    }
    return sorted;
  }
  return value;
};

/** Serializes an OpBundleV1 into canonical compact UTF-8 JSON with sorted keys. */
export const canonicalizeBundleJson = (bundle: OpBundleV1): string => {
  const parsed = opBundleV1Schema.parse(bundle);
  return JSON.stringify(sortJsonKeys(parsed));
};

/** Parses and validates an untrusted OpBundleV1 payload, enforcing MAX_BUNDLE_BYTES and MAX_CHAIN_STEPS. */
export const parseOpBundle = (raw: string | Uint8Array): OpBundleV1 => {
  const byteLength = typeof raw === "string" ? textEncoder.encode(raw).byteLength : raw.byteLength;
  if (byteLength > MAX_BUNDLE_BYTES) {
    throw new Error(`OpBundle size ${byteLength} exceeds limit of ${MAX_BUNDLE_BYTES} bytes`);
  }
  const text = typeof raw === "string" ? raw : textDecoder.decode(raw);
  const parsedJson: unknown = JSON.parse(text);
  return opBundleV1Schema.parse(parsedJson);
};
