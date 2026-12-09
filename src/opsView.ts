import type {
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResponse,
  FileStatus,
  LineMapHunk,
  OpCommentProjectionPayload,
  Side,
} from "@purr/api-types";
import {
  ABSENT_BLOB_OID,
  createRepoBlobStore,
  splitLinesBytes,
  type BlobOid,
  type FileLineCorrespondence,
  type RepoPath,
} from "@purr/ops";
import type { Scope } from "@purr/scope";

import * as git from "./git.ts";
import { resolveScopeOpsInternal, type ResolvedScopeOps, type ResolvedVerifiedOp } from "./ops.ts";
import { BadRequest } from "./scope.ts";
import { leftCommitOf, replayConflictOf, type ResolvedScope } from "./scopeResolver.ts";
import type { Session } from "./review.ts";

const textDecoder = new TextDecoder("utf-8");

const splitLinesText = (bytes: Uint8Array | null): string[] => {
  if (!bytes || bytes.length === 0) return [];
  const raw = splitLinesBytes(bytes);
  return raw.map((line) => {
    let end = line.length;
    if (end > 0 && line[end - 1] === 0x0a) end--;
    if (end > 0 && line[end - 1] === 0x0d) end--;
    return textDecoder.decode(line.subarray(0, end));
  });
};

const isBinaryBytes = (bytes: Uint8Array | null): boolean => {
  if (!bytes) return false;
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const formatHunkHeader = (
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
): string => `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

const buildPureAddOrDeleteDiffFile = (
  path: string,
  status: FileStatus,
  oldBlob: string | null,
  newBlob: string | null,
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null,
): DiffFile => {
  const binary = isBinaryBytes(oldBytes) || isBinaryBytes(newBytes);
  if (binary) {
    return {
      oldPath: oldBlob === null ? null : path,
      path: newBlob === null ? null : path,
      oldBlob,
      newBlob,
      status,
      binary: true,
      hunks: [],
      displayPath: path,
      additions: 0,
      deletions: 0,
    };
  }
  const lines = oldBlob === null ? splitLinesText(newBytes) : splitLinesText(oldBytes);
  const diffLines: DiffLine[] = lines.map((text, idx) =>
    oldBlob === null
      ? { type: "add", oldNumber: null, newNumber: idx + 1, text }
      : { type: "del", oldNumber: idx + 1, newNumber: null, text },
  );
  const count = diffLines.length;
  const hunks: DiffHunk[] =
    count === 0
      ? []
      : [
          {
            header:
              oldBlob === null
                ? formatHunkHeader(0, 0, 1, count)
                : formatHunkHeader(1, count, 0, 0),
            oldStart: oldBlob === null ? 0 : 1,
            newStart: oldBlob === null ? 1 : 0,
            lines: diffLines,
          },
        ];
  return {
    oldPath: oldBlob === null ? null : path,
    path: newBlob === null ? null : path,
    oldBlob,
    newBlob,
    status,
    binary: false,
    hunks,
    displayPath: path,
    additions: oldBlob === null ? count : 0,
    deletions: oldBlob === null ? 0 : count,
  };
};

const diffBlobPair = async (
  dir: string,
  path: string,
  status: FileStatus,
  oldBlob: string | null,
  newBlob: string | null,
  context: number,
  ignoreWhitespace: boolean,
  blobs: ReadonlyMap<BlobOid, Uint8Array | null>,
): Promise<DiffFile | null> => {
  const oldBytes = oldBlob ? (blobs.get(oldBlob) ?? null) : null;
  const newBytes = newBlob ? (blobs.get(newBlob) ?? null) : null;

  if (oldBlob === null || newBlob === null) {
    return buildPureAddOrDeleteDiffFile(path, status, oldBlob, newBlob, oldBytes, newBytes);
  }
  if (oldBlob === newBlob) return null;

  const flags = ["diff", `--unified=${context}`, "--no-color", "--full-index"];
  if (ignoreWhitespace) flags.push("-w");
  const raw = await git.gitOrNull("-C", dir, ...flags, oldBlob, newBlob);
  if (raw === null) {
    throw new Error(`git diff failed for blobs ${oldBlob}..${newBlob}`);
  }
  const parsed = git.parseDiff(raw);
  const first = parsed[0];
  if (!first) {
    // Whitespace-only difference between blobs when ignoreWhitespace=true
    return null;
  }
  return {
    ...first,
    oldPath: path,
    path,
    oldBlob,
    newBlob,
    status,
    displayPath: path,
  };
};

/** Computes isolated PreBlob -> PostBlob DiffResponses for a specific verified op step. */
export const diffsForOpStep = async (
  session: Session,
  resolved: ResolvedScope,
  resolvedOps: ResolvedScopeOps,
  stepId: string,
  paths: readonly string[] | undefined,
  context: number,
  ignoreWhitespace: boolean,
): Promise<DiffResponse[]> => {
  const op = resolvedOps.ops.find((o) => o.stepId === stepId);
  if (!op) {
    throw new BadRequest(`unknown operation step: ${stepId}`);
  }
  const revs = { left: resolved.left, right: resolved.right };
  const blobStore = createRepoBlobStore(session.dir);
  const neededOids: BlobOid[] = [];
  for (const f of op.files) {
    if (f.oldBlob) neededOids.push(f.oldBlob);
    if (f.newBlob) neededOids.push(f.newBlob);
  }
  const blobs = await blobStore.getBlobs(neededOids);

  const builtByPath = new Map<string, DiffFile>();
  for (const f of op.files) {
    if (paths && !paths.includes(f.path)) continue;
    const df = await diffBlobPair(
      session.dir,
      f.path,
      f.status,
      f.oldBlob,
      f.newBlob,
      context,
      ignoreWhitespace,
      blobs,
    );
    if (df) builtByPath.set(f.path, df);
  }

  if (paths === undefined) {
    return [
      {
        revs,
        files: [...builtByPath.values()],
        whitespaceOnly: false,
      },
    ];
  }

  return paths.map((p) => {
    const match = builtByPath.get(p);
    return {
      revs,
      files: match ? [match] : [],
      whitespaceOnly: false,
    };
  });
};

const diffBlobHunksU0 = async (
  dir: string,
  fromBlob: BlobOid,
  toBlob: BlobOid,
): Promise<LineMapHunk[]> => {
  if (fromBlob === toBlob) return [];
  if (fromBlob === ABSENT_BLOB_OID || toBlob === ABSENT_BLOB_OID) return [];
  const raw = await git.gitOrNull("-C", dir, "diff", "--unified=0", "--no-color", fromBlob, toBlob);
  if (raw === null) return [];
  return git.parseHunkRanges(raw);
};

/** Maps a 1-based line in `fromBlob` onto `toBlob` across `-U0` hunks; returns null if inside a changed/deleted hunk. */
const mapLineAcrossHunks = (line: number, hunks: readonly LineMapHunk[]): number | null => {
  let offset = 0;
  for (const h of hunks) {
    if (h.fromCount === 0) {
      // Pure insertion in `toBlob` after line `h.fromStart`
      if (line <= h.fromStart) {
        return line + offset;
      }
      offset += h.toCount;
      continue;
    }
    const hunkEnd = h.fromStart + h.fromCount - 1;
    if (line < h.fromStart) {
      return line + offset;
    }
    if (line <= hunkEnd) {
      // Line was modified or deleted!
      return null;
    }
    offset += h.toCount - h.fromCount;
  }
  return line + offset;
};

/** Reverse maps a 1-based line in `toBlob` back onto `fromBlob` across `-U0` hunks; returns null if inside an added/modified hunk. */
const reverseMapLineAcrossHunks = (line: number, hunks: readonly LineMapHunk[]): number | null => {
  let offset = 0;
  for (const h of hunks) {
    if (h.toCount === 0) {
      // Pure deletion from `fromBlob`; lines after `h.toStart` shift back
      if (line <= h.toStart) {
        return line - offset;
      }
      offset -= h.fromCount;
      continue;
    }
    const hunkEnd = h.toStart + h.toCount - 1;
    if (line < h.toStart) {
      return line - offset;
    }
    if (line <= hunkEnd) {
      return null;
    }
    offset += h.toCount - h.fromCount;
  }
  return line - offset;
};

const stepForwardLine = (
  lineMaps: readonly FileLineCorrespondence[],
  path: RepoPath,
  line: number,
): { path: RepoPath; line: number } | null => {
  for (const m of lineMaps) {
    if (m.srcPath !== path) continue;
    for (const p of m.pairs) {
      if (p.srcLine === line) {
        return { path: m.dstPath, line: p.dstLine };
      }
    }
  }
  return null;
};

const stepBackwardLine = (
  lineMaps: readonly FileLineCorrespondence[],
  path: RepoPath,
  line: number,
): { path: RepoPath; line: number } | null => {
  for (const m of lineMaps) {
    if (m.dstPath !== path) continue;
    for (const p of m.pairs) {
      if (p.dstLine === line) {
        return { path: m.srcPath, line: p.srcLine };
      }
    }
  }
  return null;
};

const blobOfPathInTree = async (dir: string, rev: string, path: string): Promise<BlobOid> => {
  if (!rev || rev === git.EMPTY_TREE_SHA || rev === ABSENT_BLOB_OID) return ABSENT_BLOB_OID;
  const oid = await git.gitOrNull("-C", dir, "rev-parse", "--verify", "--quiet", `${rev}:${path}`);
  return oid && /^[0-9a-f]{40}$/.test(oid.trim()) ? oid.trim() : ABSENT_BLOB_OID;
};

/**
 * Projects a line coordinate `(side, path, line)` from an intermediate op diff
 * onto `Scope.head` (`RIGHT`) or `Scope.base` (`LEFT`), reporting `supersededByResidual: true`
 * if a subsequent edit overwrote or deleted that line before the scope boundary.
 */
export const projectOpLineToScope = async (
  session: Session,
  rawScope: Scope | string | null | undefined,
  query: {
    stepId: string;
    path: string;
    side: Side;
    line: number;
  },
): Promise<OpCommentProjectionPayload> => {
  const resolvedOps = await resolveScopeOpsInternal(session, rawScope);
  const opIndex = resolvedOps.ops.findIndex((o) => o.stepId === query.stepId);
  if (opIndex === -1) {
    throw new BadRequest(`unknown operation step: ${query.stepId}`);
  }

  const op = resolvedOps.ops[opIndex]!;
  let curPath = query.path;
  let curLine = query.line;

  if (query.side === "RIGHT") {
    let curBlob = op.step.outputs[curPath] ?? ABSENT_BLOB_OID;
    if (curBlob === ABSENT_BLOB_OID) {
      return {
        stepId: query.stepId,
        path: query.path,
        side: query.side,
        line: query.line,
        projectedSide: null,
        projectedPath: null,
        projectedLine: null,
        commitOid: null,
        supersededByResidual: true,
      };
    }

    for (let j = opIndex + 1; j < resolvedOps.ops.length; j++) {
      const nextOp = resolvedOps.ops[j]!;
      if (nextOp.step.inputs[curPath] === undefined) continue;
      // If there was a residual gap between curBlob and nextOp.inputs[curPath], map across it first.
      const nextInBlob = nextOp.step.inputs[curPath] ?? ABSENT_BLOB_OID;
      if (nextInBlob !== curBlob) {
        const gapHunks = await diffBlobHunksU0(session.dir, curBlob, nextInBlob);
        const mapped = mapLineAcrossHunks(curLine, gapHunks);
        if (mapped === null) {
          return {
            stepId: query.stepId,
            path: query.path,
            side: query.side,
            line: query.line,
            projectedSide: null,
            projectedPath: null,
            projectedLine: null,
            commitOid: null,
            supersededByResidual: true,
          };
        }
        curLine = mapped;
      }

      const stepped = stepForwardLine(nextOp.lineMaps, curPath, curLine);
      if (!stepped) {
        return {
          stepId: query.stepId,
          path: query.path,
          side: query.side,
          line: query.line,
          projectedSide: null,
          projectedPath: null,
          projectedLine: null,
          commitOid: null,
          supersededByResidual: true,
        };
      }
      curPath = stepped.path;
      curLine = stepped.line;
      curBlob = nextOp.step.outputs[curPath] ?? ABSENT_BLOB_OID;
      if (curBlob === ABSENT_BLOB_OID) {
        return {
          stepId: query.stepId,
          path: query.path,
          side: query.side,
          line: query.line,
          projectedSide: null,
          projectedPath: null,
          projectedLine: null,
          commitOid: null,
          supersededByResidual: true,
        };
      }
    }

    const headBlob = await blobOfPathInTree(session.dir, resolvedOps.head, curPath);
    if (headBlob === ABSENT_BLOB_OID) {
      return {
        stepId: query.stepId,
        path: query.path,
        side: query.side,
        line: query.line,
        projectedSide: null,
        projectedPath: null,
        projectedLine: null,
        commitOid: null,
        supersededByResidual: true,
      };
    }

    let finalLine: number | null = curLine;
    if (curBlob !== headBlob) {
      const tailHunks = await diffBlobHunksU0(session.dir, curBlob, headBlob);
      finalLine = mapLineAcrossHunks(curLine, tailHunks);
    }

    if (finalLine === null) {
      return {
        stepId: query.stepId,
        path: query.path,
        side: query.side,
        line: query.line,
        projectedSide: null,
        projectedPath: null,
        projectedLine: null,
        commitOid: null,
        supersededByResidual: true,
      };
    }

    return {
      stepId: query.stepId,
      path: query.path,
      side: query.side,
      line: query.line,
      projectedSide: "RIGHT",
      projectedPath: curPath,
      projectedLine: finalLine,
      commitOid: resolvedOps.head,
      supersededByResidual: false,
    };
  }

  // Backward projection for LEFT side -> Scope.base
  let curBlob = op.step.inputs[curPath] ?? ABSENT_BLOB_OID;
  if (curBlob === ABSENT_BLOB_OID) {
    return {
      stepId: query.stepId,
      path: query.path,
      side: query.side,
      line: query.line,
      projectedSide: null,
      projectedPath: null,
      projectedLine: null,
      commitOid: null,
      supersededByResidual: true,
    };
  }

  for (let j = opIndex - 1; j >= 0; j--) {
    const prevOp = resolvedOps.ops[j]!;
    if (prevOp.step.outputs[curPath] === undefined) continue;
    const prevOutBlob = prevOp.step.outputs[curPath] ?? ABSENT_BLOB_OID;
    if (prevOutBlob !== curBlob) {
      const gapHunks = await diffBlobHunksU0(session.dir, prevOutBlob, curBlob);
      const mapped = reverseMapLineAcrossHunks(curLine, gapHunks);
      if (mapped === null) {
        return {
          stepId: query.stepId,
          path: query.path,
          side: query.side,
          line: query.line,
          projectedSide: null,
          projectedPath: null,
          projectedLine: null,
          commitOid: null,
          supersededByResidual: true,
        };
      }
      curLine = mapped;
    }

    const stepped = stepBackwardLine(prevOp.lineMaps, curPath, curLine);
    if (!stepped) {
      return {
        stepId: query.stepId,
        path: query.path,
        side: query.side,
        line: query.line,
        projectedSide: null,
        projectedPath: null,
        projectedLine: null,
        commitOid: null,
        supersededByResidual: true,
      };
    }
    curPath = stepped.path;
    curLine = stepped.line;
    curBlob = prevOp.step.inputs[curPath] ?? ABSENT_BLOB_OID;
    if (curBlob === ABSENT_BLOB_OID) {
      return {
        stepId: query.stepId,
        path: query.path,
        side: query.side,
        line: query.line,
        projectedSide: null,
        projectedPath: null,
        projectedLine: null,
        commitOid: null,
        supersededByResidual: true,
      };
    }
  }

  const baseBlob = await blobOfPathInTree(session.dir, resolvedOps.base, curPath);
  if (baseBlob === ABSENT_BLOB_OID) {
    return {
      stepId: query.stepId,
      path: query.path,
      side: query.side,
      line: query.line,
      projectedSide: null,
      projectedPath: null,
      projectedLine: null,
      commitOid: null,
      supersededByResidual: true,
    };
  }

  let finalLine: number | null = curLine;
  if (baseBlob !== curBlob) {
    const leadHunks = await diffBlobHunksU0(session.dir, baseBlob, curBlob);
    finalLine = reverseMapLineAcrossHunks(curLine, leadHunks);
  }

  if (finalLine === null) {
    return {
      stepId: query.stepId,
      path: query.path,
      side: query.side,
      line: query.line,
      projectedSide: null,
      projectedPath: null,
      projectedLine: null,
      commitOid: null,
      supersededByResidual: true,
    };
  }

  return {
    stepId: query.stepId,
    path: query.path,
    side: query.side,
    line: query.line,
    projectedSide: "LEFT",
    projectedPath: curPath,
    projectedLine: finalLine,
    commitOid: resolvedOps.base,
    supersededByResidual: false,
  };
};

interface FileOpClaims {
  /** Base line -> Head line for verified 0-residual in-place RenameIdentifier pairs. */
  readonly renameOldToNew: Map<number, number>;
  /** Old lines claimed with 0 residual by MoveSpan removal or DeleteSpan. */
  readonly claimedOldLines: Set<number>;
  /** New lines claimed with 0 residual by MoveSpan insertion. */
  readonly claimedNewLines: Set<number>;
}

const projectLineForwardToEnd = async (
  dir: string,
  ops: readonly ResolvedVerifiedOp[],
  startOpIdx: number,
  startPath: RepoPath,
  startLine: number,
  targetPath: RepoPath,
  targetHeadBlob: BlobOid,
): Promise<number | null> => {
  let curPath = startPath;
  let curLine = startLine;
  let curBlob = ops[startOpIdx]!.step.outputs[curPath] ?? ABSENT_BLOB_OID;
  if (curBlob === ABSENT_BLOB_OID) return null;

  for (let j = startOpIdx + 1; j < ops.length; j++) {
    const nextOp = ops[j]!;
    if (nextOp.step.inputs[curPath] === undefined) continue;
    const nextInBlob = nextOp.step.inputs[curPath] ?? ABSENT_BLOB_OID;
    if (nextInBlob !== curBlob) {
      const hunks = await diffBlobHunksU0(dir, curBlob, nextInBlob);
      const mapped = mapLineAcrossHunks(curLine, hunks);
      if (mapped === null) return null;
      curLine = mapped;
    }
    const stepped = stepForwardLine(nextOp.lineMaps, curPath, curLine);
    if (!stepped) return null;
    curPath = stepped.path;
    curLine = stepped.line;
    curBlob = nextOp.step.outputs[curPath] ?? ABSENT_BLOB_OID;
    if (curBlob === ABSENT_BLOB_OID) return null;
  }

  if (curPath !== targetPath || targetHeadBlob === ABSENT_BLOB_OID) return null;
  if (curBlob === targetHeadBlob) return curLine;
  const tailHunks = await diffBlobHunksU0(dir, curBlob, targetHeadBlob);
  return mapLineAcrossHunks(curLine, tailHunks);
};

const projectLineBackwardToStart = async (
  dir: string,
  ops: readonly ResolvedVerifiedOp[],
  startOpIdx: number,
  startPath: RepoPath,
  startLine: number,
  targetOldPath: RepoPath,
  targetBaseBlob: BlobOid,
): Promise<number | null> => {
  let curPath = startPath;
  let curLine = startLine;
  let curBlob = ops[startOpIdx]!.step.inputs[curPath] ?? ABSENT_BLOB_OID;
  if (curBlob === ABSENT_BLOB_OID) return null;

  for (let j = startOpIdx - 1; j >= 0; j--) {
    const prevOp = ops[j]!;
    if (prevOp.step.outputs[curPath] === undefined) continue;
    const prevOutBlob = prevOp.step.outputs[curPath] ?? ABSENT_BLOB_OID;
    if (prevOutBlob !== curBlob) {
      const hunks = await diffBlobHunksU0(dir, prevOutBlob, curBlob);
      const mapped = reverseMapLineAcrossHunks(curLine, hunks);
      if (mapped === null) return null;
      curLine = mapped;
    }
    const stepped = stepBackwardLine(prevOp.lineMaps, curPath, curLine);
    if (!stepped) return null;
    curPath = stepped.path;
    curLine = stepped.line;
    curBlob = prevOp.step.inputs[curPath] ?? ABSENT_BLOB_OID;
    if (curBlob === ABSENT_BLOB_OID) return null;
  }

  if (curPath !== targetOldPath || targetBaseBlob === ABSENT_BLOB_OID) return null;
  if (curBlob === targetBaseBlob) return curLine;
  const leadHunks = await diffBlobHunksU0(dir, targetBaseBlob, curBlob);
  return reverseMapLineAcrossHunks(curLine, leadHunks);
};

const computeFileClaims = async (
  dir: string,
  file: DiffFile,
  ops: readonly ResolvedVerifiedOp[],
  blobLinesMap: ReadonlyMap<BlobOid, string[]>,
): Promise<FileOpClaims> => {
  const renameOldToNew = new Map<number, number>();
  const claimedOldLines = new Set<number>();
  const claimedNewLines = new Set<number>();

  const oldPath = file.oldPath ?? file.path ?? "";
  const newPath = file.path ?? file.oldPath ?? "";
  const baseBlob = file.oldBlob ?? ABSENT_BLOB_OID;
  const headBlob = file.newBlob ?? ABSENT_BLOB_OID;
  const baseLines = blobLinesMap.get(baseBlob) ?? [];
  const headLines = blobLinesMap.get(headBlob) ?? [];

  for (let i = 0; i < ops.length; i++) {
    const opEntry = ops[i]!;
    if (opEntry.superseded) continue;
    const op = opEntry.step.op;

    if (op.kind === "rename_id") {
      for (const m of opEntry.lineMaps) {
        if (m.srcPath !== oldPath && m.dstPath !== newPath) continue;
        const inLines = blobLinesMap.get(opEntry.step.inputs[m.srcPath] ?? ABSENT_BLOB_OID) ?? [];
        const outLines = blobLinesMap.get(opEntry.step.outputs[m.dstPath] ?? ABSENT_BLOB_OID) ?? [];
        for (const pair of m.pairs) {
          if (pair.kind !== "renamed") continue;
          const baseLine = await projectLineBackwardToStart(
            dir,
            ops,
            i,
            m.srcPath,
            pair.srcLine,
            oldPath,
            baseBlob,
          );
          const headLine = await projectLineForwardToEnd(
            dir,
            ops,
            i,
            m.dstPath,
            pair.dstLine,
            newPath,
            headBlob,
          );
          if (baseLine === null || headLine === null) continue;
          // Residual-line check: only claim if neither side was modified by a residual edit.
          if (
            baseLines[baseLine - 1] === inLines[pair.srcLine - 1] &&
            headLines[headLine - 1] === outLines[pair.dstLine - 1]
          ) {
            renameOldToNew.set(baseLine, headLine);
          }
        }
      }
      continue;
    }

    if (op.kind === "delete_span" && op.path === oldPath) {
      const inLines = blobLinesMap.get(opEntry.step.inputs[op.path] ?? ABSENT_BLOB_OID) ?? [];
      for (let srcLine = op.range[0]; srcLine <= op.range[1]; srcLine++) {
        const baseLine = await projectLineBackwardToStart(
          dir,
          ops,
          i,
          op.path,
          srcLine,
          oldPath,
          baseBlob,
        );
        if (baseLine !== null && baseLines[baseLine - 1] === inLines[srcLine - 1]) {
          claimedOldLines.add(baseLine);
        }
      }
      continue;
    }

    if (op.kind === "move_span") {
      if (op.srcPath === oldPath && op.srcPath !== op.dstPath) {
        const inLines = blobLinesMap.get(opEntry.step.inputs[op.srcPath] ?? ABSENT_BLOB_OID) ?? [];
        for (let srcLine = op.srcRange[0]; srcLine <= op.srcRange[1]; srcLine++) {
          const baseLine = await projectLineBackwardToStart(
            dir,
            ops,
            i,
            op.srcPath,
            srcLine,
            oldPath,
            baseBlob,
          );
          if (baseLine !== null && baseLines[baseLine - 1] === inLines[srcLine - 1]) {
            claimedOldLines.add(baseLine);
          }
        }
      }

      if (op.dstPath === newPath) {
        const outLines =
          blobLinesMap.get(opEntry.step.outputs[op.dstPath] ?? ABSENT_BLOB_OID) ?? [];
        const movedMap = opEntry.lineMaps.find(
          (m) => m.srcPath === op.srcPath && m.dstPath === op.dstPath,
        );
        if (movedMap) {
          for (const pair of movedMap.pairs) {
            if (pair.kind !== "moved") continue;
            const headLine = await projectLineForwardToEnd(
              dir,
              ops,
              i,
              op.dstPath,
              pair.dstLine,
              newPath,
              headBlob,
            );
            // Residual-line check: if a later residual modified this moved line, do NOT claim it!
            if (headLine !== null && headLines[headLine - 1] === outLines[pair.dstLine - 1]) {
              claimedNewLines.add(headLine);
            }
          }
        }
      }
    }
  }

  return { renameOldToNew, claimedOldLines, claimedNewLines };
};

const recutHunksWithContext = (lines: readonly DiffLine[], context: number): DiffHunk[] => {
  const changeIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.type;
    if (t === "add" || t === "del") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const groups: { startIdx: number; endIdx: number }[] = [];
  let curStart = Math.max(0, changeIndices[0]! - context);
  let curEnd = Math.min(lines.length - 1, changeIndices[0]! + context);

  for (let k = 1; k < changeIndices.length; k++) {
    const idx = changeIndices[k]!;
    const nextStart = Math.max(0, idx - context);
    const nextEnd = Math.min(lines.length - 1, idx + context);
    if (nextStart <= curEnd + 1) {
      curEnd = nextEnd;
    } else {
      groups.push({ startIdx: curStart, endIdx: curEnd });
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  groups.push({ startIdx: curStart, endIdx: curEnd });

  return groups.map(({ startIdx, endIdx }) => {
    const slice = lines.slice(startIdx, endIdx + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | null = null;
    let firstNew: number | null = null;
    for (const l of slice) {
      if (l.oldNumber !== null) {
        if (firstOld === null) firstOld = l.oldNumber;
        oldCount++;
      }
      if (l.newNumber !== null) {
        if (firstNew === null) firstNew = l.newNumber;
        newCount++;
      }
    }
    const oldStart = firstOld ?? 0;
    const newStart = firstNew ?? 0;
    return {
      header: formatHunkHeader(oldStart, oldCount, newStart, newCount),
      oldStart,
      newStart,
      lines: slice,
    };
  });
};

const transformHunkToResidual = (
  hunk: DiffHunk,
  claims: FileOpClaims,
  context: number,
): DiffHunk[] => {
  const transformed: DiffLine[] = [];
  let delBuf: DiffLine[] = [];
  let addBuf: DiffLine[] = [];

  const flushBlock = () => {
    if (delBuf.length === 0 && addBuf.length === 0) return;

    const addByNewLine = new Map<number, DiffLine>();
    for (const a of addBuf) {
      if (a.newNumber !== null) addByNewLine.set(a.newNumber, a);
    }

    const matchedAddLines = new Set<number>();
    const remainingDels: DiffLine[] = [];
    const contextPairs: { oldNumber: number; newNumber: number; text: string }[] = [];

    for (const d of delBuf) {
      if (d.oldNumber !== null && claims.claimedOldLines.has(d.oldNumber)) {
        continue;
      }
      if (d.oldNumber !== null) {
        const pairedNew = claims.renameOldToNew.get(d.oldNumber);
        if (pairedNew !== undefined) {
          const addMatch = addByNewLine.get(pairedNew);
          if (addMatch) {
            matchedAddLines.add(pairedNew);
            contextPairs.push({
              oldNumber: d.oldNumber,
              newNumber: pairedNew,
              text: addMatch.text,
            });
            continue;
          }
        }
      }
      remainingDels.push(d);
    }

    const remainingAdds: DiffLine[] = [];
    for (const a of addBuf) {
      if (a.newNumber !== null && matchedAddLines.has(a.newNumber)) continue;
      if (a.newNumber !== null && claims.claimedNewLines.has(a.newNumber)) {
        transformed.push({
          type: "context",
          oldNumber: null,
          newNumber: a.newNumber,
          text: a.text,
        });
        continue;
      }
      remainingAdds.push(a);
    }

    // Emit paired rename context rows cleanly before/around remaining residual changes
    // in monotonic line order.
    let pairIdx = 0;
    let delIdx = 0;
    let addIdx = 0;
    while (
      pairIdx < contextPairs.length ||
      delIdx < remainingDels.length ||
      addIdx < remainingAdds.length
    ) {
      const nextPair = contextPairs[pairIdx];
      const nextDel = remainingDels[delIdx];
      if (
        nextPair &&
        (!nextDel || (nextDel.oldNumber ?? Number.MAX_SAFE_INTEGER) > nextPair.oldNumber)
      ) {
        transformed.push({
          type: "context",
          oldNumber: nextPair.oldNumber,
          newNumber: nextPair.newNumber,
          text: nextPair.text,
        });
        pairIdx++;
        continue;
      }
      while (delIdx < remainingDels.length) {
        const d = remainingDels[delIdx]!;
        if (nextPair && d.oldNumber !== null && d.oldNumber > nextPair.oldNumber) {
          break;
        }
        transformed.push(d);
        delIdx++;
      }
      while (addIdx < remainingAdds.length) {
        const a = remainingAdds[addIdx]!;
        if (nextPair && a.newNumber !== null && a.newNumber > nextPair.newNumber) {
          break;
        }
        transformed.push(a);
        addIdx++;
      }
    }

    delBuf = [];
    addBuf = [];
  };

  for (const line of hunk.lines) {
    if (line.type === "del") {
      if (addBuf.length > 0) flushBlock();
      delBuf.push(line);
    } else if (line.type === "add") {
      addBuf.push(line);
    } else {
      flushBlock();
      transformed.push(line);
    }
  }
  flushBlock();

  return recutHunksWithContext(transformed, context);
};

/**
 * Derives fixed-anchor residual `DiffFile`s directly from the scope's shown (or hidden-whitespace)
 * `DiffFile`s without running an independent `git diff` that realigns untouched lines.
 */
export const deriveResidualFilesFromShown = async (
  session: Session,
  resolved: ResolvedScope,
  resolvedOps: ResolvedScopeOps,
  shownFiles: readonly DiffFile[],
  context: number,
): Promise<{ files: DiffFile[]; emptiedPaths: Set<string> }> => {
  if (resolvedOps.ops.length === 0 || shownFiles.length === 0) {
    return { files: [...shownFiles], emptiedPaths: new Set() };
  }

  const blobOids = new Set<BlobOid>();
  for (const f of shownFiles) {
    if (f.oldBlob) blobOids.add(f.oldBlob);
    if (f.newBlob) blobOids.add(f.newBlob);
  }
  for (const op of resolvedOps.ops) {
    for (const oid of Object.values(op.step.inputs)) {
      if (oid !== ABSENT_BLOB_OID) blobOids.add(oid);
    }
    for (const oid of Object.values(op.step.outputs)) {
      if (oid !== ABSENT_BLOB_OID) blobOids.add(oid);
    }
  }

  const blobStore = createRepoBlobStore(session.dir);
  const rawBlobs = await blobStore.getBlobs([...blobOids]);
  const blobLinesMap = new Map<BlobOid, string[]>();
  for (const [oid, bytes] of rawBlobs) {
    blobLinesMap.set(oid, splitLinesText(bytes));
  }

  const outFiles: DiffFile[] = [];
  const emptiedPaths = new Set<string>();

  for (const file of shownFiles) {
    const claims = await computeFileClaims(session.dir, file, resolvedOps.ops, blobLinesMap);
    if (
      claims.renameOldToNew.size === 0 &&
      claims.claimedOldLines.size === 0 &&
      claims.claimedNewLines.size === 0
    ) {
      outFiles.push(file);
      continue;
    }

    const newHunks: DiffHunk[] = [];
    for (const hunk of file.hunks) {
      newHunks.push(...transformHunkToResidual(hunk, claims, context));
    }

    if (newHunks.length === 0) {
      if (file.path) emptiedPaths.add(file.path);
      if (file.oldPath) emptiedPaths.add(file.oldPath);
      continue;
    }

    let additions = 0;
    let deletions = 0;
    for (const h of newHunks) {
      for (const l of h.lines) {
        if (l.type === "add") additions++;
        else if (l.type === "del") deletions++;
      }
    }

    const paths = { path: file.path ?? file.oldPath ?? "", oldPath: file.oldPath };
    const leftCommit = leftCommitOf(resolved, { status: file.status, ...paths });
    outFiles.push({
      ...file,
      hunks: newHunks,
      additions,
      deletions,
      ...(leftCommit === undefined ? {} : { leftCommit }),
      ...(replayConflictOf(resolved, paths) ? { replayConflict: true as const } : {}),
    });
  }

  return { files: outFiles, emptiedPaths };
};
