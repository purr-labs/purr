import {
  ABSENT_BLOB,
  deleteSpanOpSchema,
  moveSpanOpSchema,
  type DeleteSpanOp,
  type FileLineCorrespondence,
  type GrammarProvider,
  type LineMapping,
  type MoveSpanOp,
  type OpApplyResult,
  type OpReject,
  type RepoPath,
} from "./schema.ts";

const SIGNIFICANT_EXTENSIONS = [
  ".py",
  ".pyi",
  ".pyw",
  ".yaml",
  ".yml",
  ".coffee",
  ".pug",
  ".jade",
  ".haml",
  ".slim",
  ".sass",
  ".styl",
  ".nim",
  ".hs",
  ".lhs",
  ".elm",
  ".fs",
  ".fsi",
  ".fsx",
  ".mk",
];

const SIGNIFICANT_NAMES = ["Makefile", "makefile", "GNUmakefile", "Snakefile"];

/** Mirrors Purr's indentation-significant file policy so @purr/ops has zero imports from src/. */
export const isIndentationSignificant = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    SIGNIFICANT_NAMES.includes(name) || SIGNIFICANT_EXTENSIONS.some((ext) => name.endsWith(ext))
  );
};

const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Splits raw bytes into line slices preserving exact `\n` or `\r\n` terminators. */
export const splitLinesBytes = (bytes: Uint8Array): Uint8Array[] => {
  if (bytes.length === 0) return [];
  const lines: Uint8Array[] = [];
  let lineStart = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === NEWLINE_BYTE) {
      lines.push(bytes.subarray(lineStart, i + 1));
      lineStart = i + 1;
    }
  }
  if (lineStart < bytes.length) {
    lines.push(bytes.subarray(lineStart));
  }
  return lines;
};

const joinLinesBytes = (lines: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const line of lines) total += line.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const line of lines) {
    out.set(line, offset);
    offset += line.length;
  }
  return out;
};

const endsWithNewline = (line: Uint8Array): boolean =>
  line.length > 0 && line[line.length - 1] === NEWLINE_BYTE;

const isLineEmpty = (line: Uint8Array): boolean => {
  let len = line.length;
  if (len > 0 && line[len - 1] === NEWLINE_BYTE) len--;
  if (len > 0 && line[len - 1] === CR_BYTE) len--;
  return len === 0;
};

const startsWithBytes = (line: Uint8Array, prefix: Uint8Array): boolean => {
  if (line.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (line[i] !== prefix[i]) return false;
  }
  return true;
};

const reindentLine = (
  line: Uint8Array,
  stripPrefix: Uint8Array,
  addPrefix: Uint8Array,
): Uint8Array | null => {
  if (isLineEmpty(line)) return line;
  if (!startsWithBytes(line, stripPrefix)) return null;
  const remainder = line.subarray(stripPrefix.length);
  const out = new Uint8Array(addPrefix.length + remainder.length);
  out.set(addPrefix, 0);
  out.set(remainder, addPrefix.length);
  return out;
};

const reject = (reason: string): OpReject => ({ ok: false, reason });

const checkReindentSyntax = (
  grammars: GrammarProvider | undefined,
  dstPath: string,
  oldDstBytes: Uint8Array | null | undefined,
  newDstBytes: Uint8Array,
): string | null => {
  if (!grammars || !grammars.languageForPath(dstPath)) return null;
  const newTree = grammars.parse(dstPath, textDecoder.decode(newDstBytes));
  if (!newTree) return null;
  const newHasError = newTree.rootNode.hasError;
  newTree.delete();
  if (!newHasError) return null;

  if (oldDstBytes && oldDstBytes.length > 0) {
    const oldTree = grammars.parse(dstPath, textDecoder.decode(oldDstBytes));
    const oldHasError = oldTree ? oldTree.rootNode.hasError : false;
    oldTree?.delete();
    if (oldHasError) return null;
  }
  return `Reindent introduced a syntax error in ${dstPath}`;
};

/** Executes a deterministic MoveSpan primitive against in-memory file bytes. */
export const applyMoveSpan = (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  rawOp: MoveSpanOp,
  grammars?: GrammarProvider,
): OpApplyResult | OpReject => {
  const parsed = moveSpanOpSchema.safeParse(rawOp);
  if (!parsed.success) {
    return reject(parsed.error.issues[0]?.message ?? "Invalid MoveSpan operation");
  }
  const op = parsed.data;

  const srcBytes = inputs.get(op.srcPath);
  if (!srcBytes) {
    return reject(`Source file missing or deleted: ${op.srcPath}`);
  }
  const srcLines = splitLinesBytes(srcBytes);
  const [srcStart, srcEnd] = op.srcRange;
  if (srcEnd > srcLines.length) {
    return reject(
      `srcRange [${srcStart}, ${srcEnd}] exceeds ${op.srcPath} line count (${srcLines.length})`,
    );
  }

  let movedLines = srcLines.slice(srcStart - 1, srcEnd);
  if (op.reindent) {
    if (isIndentationSignificant(op.srcPath) || isIndentationSignificant(op.dstPath)) {
      return reject("reindent is disallowed on indentation-significant files");
    }
    const stripBytes = textEncoder.encode(op.reindent.stripPrefix);
    const addBytes = textEncoder.encode(op.reindent.addPrefix);
    const reindented: Uint8Array[] = [];
    for (let i = 0; i < movedLines.length; i++) {
      const line = movedLines[i];
      if (!line) return reject("Internal error slicing moved span");
      const rewritten = reindentLine(line, stripBytes, addBytes);
      if (!rewritten) {
        return reject(
          `Line ${srcStart + i} in ${op.srcPath} does not start with required stripPrefix`,
        );
      }
      reindented.push(rewritten);
    }
    movedLines = reindented;
  }

  const lastMovedLine = movedLines[movedLines.length - 1];
  if (!lastMovedLine) {
    return reject("Moved span must contain at least one line");
  }

  if (op.srcPath === op.dstPath) {
    const insertLine = op.dstInsertLine;
    if (insertLine > srcLines.length + 1) {
      return reject(
        `dstInsertLine ${insertLine} exceeds ${op.dstPath} line count + 1 (${srcLines.length + 1})`,
      );
    }
    if (insertLine <= srcLines.length && !endsWithNewline(lastMovedLine)) {
      return reject("Cannot move a line lacking a trailing newline before another line");
    }
    const lastExistingLine = srcLines[srcLines.length - 1];
    if (
      insertLine === srcLines.length + 1 &&
      srcEnd < srcLines.length &&
      lastExistingLine &&
      !endsWithNewline(lastExistingLine)
    ) {
      return reject("Cannot append moved lines after a line lacking a trailing newline");
    }

    const movedCount = srcEnd - srcStart + 1;
    const newLines: Uint8Array[] = [];
    const pairs: LineMapping[] = [];

    if (insertLine < srcStart) {
      // Moving upward: [1..insertLine-1], [srcStart..srcEnd], [insertLine..srcStart-1], [srcEnd+1..N]
      for (let line = 1; line < insertLine; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
      for (let idx = 0; idx < movedLines.length; idx++) {
        newLines.push(movedLines[idx]!);
        pairs.push({ srcLine: srcStart + idx, dstLine: newLines.length, kind: "moved" });
      }
      for (let line = insertLine; line < srcStart; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
      for (let line = srcEnd + 1; line <= srcLines.length; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
    } else {
      // Moving downward: [1..srcStart-1], [srcEnd+1..insertLine-1], [srcStart..srcEnd], [insertLine..N]
      for (let line = 1; line < srcStart; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
      for (let line = srcEnd + 1; line < insertLine; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
      for (let idx = 0; idx < movedLines.length; idx++) {
        newLines.push(movedLines[idx]!);
        pairs.push({ srcLine: srcStart + idx, dstLine: newLines.length, kind: "moved" });
      }
      for (let line = insertLine; line <= srcLines.length; line++) {
        newLines.push(srcLines[line - 1]!);
        pairs.push({ srcLine: line, dstLine: newLines.length, kind: "preserved" });
      }
    }

    const outBytes = joinLinesBytes(newLines);
    if (op.reindent) {
      const syntaxErr = checkReindentSyntax(grammars, op.dstPath, srcBytes, outBytes);
      if (syntaxErr) return reject(syntaxErr);
    }

    const outputs = new Map<RepoPath, Uint8Array | null>();
    outputs.set(op.srcPath, outBytes);
    return {
      ok: true,
      outputs,
      lineMaps: [{ srcPath: op.srcPath, dstPath: op.dstPath, pairs }],
      summary: {
        kind: "move_span",
        filesTouched: 1,
        linesMoved: movedCount,
        ...(op.symbolHint ? { symbolHint: op.symbolHint } : {}),
      },
    };
  }

  // Cross-file move
  const dstExisting = inputs.get(op.dstPath);
  const dstLines = dstExisting ? splitLinesBytes(dstExisting) : [];
  if (op.dstInsertLine > dstLines.length + 1) {
    return reject(
      `dstInsertLine ${op.dstInsertLine} exceeds ${op.dstPath} line count + 1 (${dstLines.length + 1})`,
    );
  }
  if (op.dstInsertLine <= dstLines.length && !endsWithNewline(lastMovedLine)) {
    return reject("Cannot move a line lacking a trailing newline before another line");
  }
  const dstLastLine = dstLines[dstLines.length - 1];
  if (op.dstInsertLine === dstLines.length + 1 && dstLastLine && !endsWithNewline(dstLastLine)) {
    return reject("Cannot append moved lines after a line lacking a trailing newline");
  }

  const srcSurvivingLines: Uint8Array[] = [];
  const srcSurvivingPairs: LineMapping[] = [];
  for (let line = 1; line < srcStart; line++) {
    srcSurvivingLines.push(srcLines[line - 1]!);
    srcSurvivingPairs.push({ srcLine: line, dstLine: srcSurvivingLines.length, kind: "preserved" });
  }
  for (let line = srcEnd + 1; line <= srcLines.length; line++) {
    srcSurvivingLines.push(srcLines[line - 1]!);
    srcSurvivingPairs.push({ srcLine: line, dstLine: srcSurvivingLines.length, kind: "preserved" });
  }

  const dstNewLines: Uint8Array[] = [];
  const dstPreservedPairs: LineMapping[] = [];
  const movedPairs: LineMapping[] = [];

  for (let line = 1; line < op.dstInsertLine; line++) {
    dstNewLines.push(dstLines[line - 1]!);
    dstPreservedPairs.push({ srcLine: line, dstLine: dstNewLines.length, kind: "preserved" });
  }
  for (let idx = 0; idx < movedLines.length; idx++) {
    dstNewLines.push(movedLines[idx]!);
    movedPairs.push({ srcLine: srcStart + idx, dstLine: dstNewLines.length, kind: "moved" });
  }
  for (let line = op.dstInsertLine; line <= dstLines.length; line++) {
    dstNewLines.push(dstLines[line - 1]!);
    dstPreservedPairs.push({ srcLine: line, dstLine: dstNewLines.length, kind: "preserved" });
  }

  const dstOutBytes = joinLinesBytes(dstNewLines);
  if (op.reindent) {
    const syntaxErr = checkReindentSyntax(grammars, op.dstPath, dstExisting, dstOutBytes);
    if (syntaxErr) return reject(syntaxErr);
  }

  const outputs = new Map<RepoPath, Uint8Array | null>();
  if (srcSurvivingLines.length === 0 && op.deleteEmptySrc) {
    outputs.set(op.srcPath, ABSENT_BLOB);
  } else {
    outputs.set(op.srcPath, joinLinesBytes(srcSurvivingLines));
  }
  outputs.set(op.dstPath, dstOutBytes);

  const lineMaps: FileLineCorrespondence[] = [
    { srcPath: op.srcPath, dstPath: op.dstPath, pairs: movedPairs },
  ];
  if (srcSurvivingPairs.length > 0) {
    lineMaps.push({ srcPath: op.srcPath, dstPath: op.srcPath, pairs: srcSurvivingPairs });
  }
  if (dstPreservedPairs.length > 0) {
    lineMaps.push({ srcPath: op.dstPath, dstPath: op.dstPath, pairs: dstPreservedPairs });
  }

  return {
    ok: true,
    outputs,
    lineMaps,
    summary: {
      kind: "move_span",
      filesTouched: 2,
      linesMoved: movedLines.length,
      ...(op.symbolHint ? { symbolHint: op.symbolHint } : {}),
    },
  };
};

/** Executes a deterministic DeleteSpan primitive against in-memory file bytes. */
export const applyDeleteSpan = (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  rawOp: DeleteSpanOp,
): OpApplyResult | OpReject => {
  const parsed = deleteSpanOpSchema.safeParse(rawOp);
  if (!parsed.success) {
    return reject(parsed.error.issues[0]?.message ?? "Invalid DeleteSpan operation");
  }
  const op = parsed.data;

  const bytes = inputs.get(op.path);
  if (!bytes) {
    return reject(`Target file missing or deleted: ${op.path}`);
  }
  const lines = splitLinesBytes(bytes);
  const [startLine, endLine] = op.range;
  if (endLine > lines.length) {
    return reject(
      `range [${startLine}, ${endLine}] exceeds ${op.path} line count (${lines.length})`,
    );
  }

  const outputs = new Map<RepoPath, Uint8Array | null>();
  if (op.deleteFile) {
    if (startLine !== 1 || endLine !== lines.length) {
      return reject("deleteFile: true requires range [1, lineCount]");
    }
    outputs.set(op.path, ABSENT_BLOB);
    return {
      ok: true,
      outputs,
      lineMaps: [],
      summary: {
        kind: "delete_span",
        filesTouched: 1,
        linesDeleted: lines.length,
      },
    };
  }

  const surviving: Uint8Array[] = [];
  const pairs: LineMapping[] = [];
  for (let line = 1; line < startLine; line++) {
    surviving.push(lines[line - 1]!);
    pairs.push({ srcLine: line, dstLine: surviving.length, kind: "preserved" });
  }
  for (let line = endLine + 1; line <= lines.length; line++) {
    surviving.push(lines[line - 1]!);
    pairs.push({ srcLine: line, dstLine: surviving.length, kind: "preserved" });
  }

  outputs.set(op.path, joinLinesBytes(surviving));
  return {
    ok: true,
    outputs,
    lineMaps: pairs.length > 0 ? [{ srcPath: op.path, dstPath: op.path, pairs }] : [],
    summary: {
      kind: "delete_span",
      filesTouched: 1,
      linesDeleted: endLine - startLine + 1,
    },
  };
};
