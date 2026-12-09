import type { Node, Tree } from "web-tree-sitter";

import {
  MAX_RENAME_FILE_BYTES,
  MAX_RENAME_FILE_LINES,
  renameIdentifierOpSchema,
  type FileLineCorrespondence,
  type GrammarProvider,
  type LineMapping,
  type OpApplyResult,
  type OpReject,
  type RenameIdentifierOp,
  type RepoPath,
} from "./schema.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const reject = (reason: string): OpReject => ({ ok: false, reason });

interface CollectedTokens {
  readonly leafCount: number;
  readonly oldMatches: readonly Node[];
  readonly preExistingNewCount: number;
}

const collectTokens = (
  root: Node,
  identifierTypes: ReadonlySet<string>,
  oldName: string,
  newName: string,
): CollectedTokens => {
  let leafCount = 0;
  const oldMatches: Node[] = [];
  let preExistingNewCount = 0;

  // Iterative DFS avoids call-stack overflow on deep CSTs.
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.childCount === 0) {
      leafCount++;
      if (identifierTypes.has(node.type)) {
        const text = node.text;
        if (text === oldName) {
          oldMatches.push(node);
        } else if (text === newName) {
          preExistingNewCount++;
        }
      }
      continue;
    }
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push(child);
    }
  }

  return { leafCount, oldMatches, preExistingNewCount };
};

const countLeafTokens = (root: Node): number => {
  let leafCount = 0;
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.childCount === 0) {
      leafCount++;
      continue;
    }
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push(child);
    }
  }
  return leafCount;
};

const countLines = (source: string): number => {
  if (source.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 0x0a) {
      if (i < source.length - 1) lines++;
    }
  }
  return lines;
};

const inTargetRanges = (
  node: Node,
  ranges: readonly (readonly [number, number])[] | null,
): boolean => {
  if (ranges === null) return true;
  const startLine = node.startPosition.row + 1;
  const endLine = node.endPosition.row + 1;
  for (const [minLine, maxLine] of ranges) {
    if (startLine >= minLine && endLine <= maxLine) {
      return true;
    }
  }
  return false;
};

interface ReplacedSite {
  readonly newStart: number;
  readonly newEnd: number;
  readonly expectedType: string;
}

/** Executes a fail-closed AST-level RenameIdentifier operation synchronously (requires warmed grammars). */
export const applyRenameIdentifier = (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  rawOp: RenameIdentifierOp,
  grammars: GrammarProvider,
): OpApplyResult | OpReject => {
  const parsed = renameIdentifierOpSchema.safeParse(rawOp);
  if (!parsed.success) {
    return reject(parsed.error.issues[0]?.message ?? "Invalid RenameIdentifier operation");
  }
  const op = parsed.data;

  if (/\s/.test(op.oldName) || /\s/.test(op.newName)) {
    return reject("oldName and newName must not contain whitespace");
  }

  // Group targets by path so multiple ranges on one file compose cleanly.
  const rangesByPath = new Map<RepoPath, (readonly [number, number])[] | null>();
  for (const target of op.targets) {
    const existing = rangesByPath.get(target.path);
    if (existing === undefined) {
      rangesByPath.set(target.path, target.range ? [target.range] : null);
    } else if (existing !== null) {
      if (!target.range) {
        rangesByPath.set(target.path, null);
      } else {
        existing.push(target.range);
      }
    }
  }

  const outputs = new Map<RepoPath, Uint8Array | null>();
  const lineMaps: FileLineCorrespondence[] = [];
  let totalSitesRenamed = 0;
  let totalPreExistingTargetCount = 0;
  let filesTouched = 0;

  for (const [path, ranges] of rangesByPath) {
    const bytes = inputs.get(path);
    if (!bytes) {
      return reject(`Target file missing or deleted: ${path}`);
    }
    if (bytes.byteLength > MAX_RENAME_FILE_BYTES) {
      return reject(
        `File ${path} exceeds MAX_RENAME_FILE_BYTES (${bytes.byteLength} > ${MAX_RENAME_FILE_BYTES})`,
      );
    }

    const lang = grammars.languageForPath(path);
    const identifierTypes = lang ? grammars.identifierNodeTypes(lang) : null;
    if (!lang || !identifierTypes) {
      return reject(`Unsupported language for AST rename: ${path}`);
    }
    const keywords = grammars.reservedKeywords?.(lang) ?? null;
    if (keywords?.has(op.newName)) {
      return reject(`newName '${op.newName}' is a reserved keyword in ${lang}`);
    }

    let source: string;
    try {
      source = textDecoder.decode(bytes);
    } catch {
      return reject(`File ${path} is not valid UTF-8`);
    }

    const lineCount = countLines(source);
    if (lineCount > MAX_RENAME_FILE_LINES) {
      return reject(
        `File ${path} exceeds MAX_RENAME_FILE_LINES (${lineCount} > ${MAX_RENAME_FILE_LINES})`,
      );
    }

    let preTree: Tree | null = null;
    let postTree: Tree | null = null;
    try {
      preTree = grammars.parse(path, source);
      if (!preTree) {
        return reject(`Unable to parse ${path}`);
      }
      if (preTree.rootNode.hasError) {
        return reject(`Input file ${path} has syntax errors (rootNode.hasError)`);
      }

      const {
        leafCount: preLeafCount,
        oldMatches,
        preExistingNewCount,
      } = collectTokens(preTree.rootNode, identifierTypes, op.oldName, op.newName);
      totalPreExistingTargetCount += preExistingNewCount;

      const selectedSites = oldMatches
        .filter((node) => inTargetRanges(node, ranges))
        .toSorted((a, b) => a.startIndex - b.startIndex);

      if (selectedSites.length === 0) {
        outputs.set(path, bytes);
        const pairs: LineMapping[] = [];
        for (let line = 1; line <= lineCount; line++) {
          pairs.push({ srcLine: line, dstLine: line, kind: "preserved" });
        }
        if (pairs.length > 0) {
          lineMaps.push({ srcPath: path, dstPath: path, pairs });
        }
        continue;
      }

      // Rewrite exact UTF-16 spans and record post-rewrite positions and changed lines.
      let rewritten = "";
      let cursor = 0;
      let delta = 0;
      const replacedSites: ReplacedSite[] = [];
      const renamedLines = new Set<number>();

      for (const site of selectedSites) {
        if (site.startIndex < cursor) {
          return reject(`Overlapping identifier site in ${path}`);
        }
        rewritten += source.slice(cursor, site.startIndex);
        const newStart = site.startIndex + delta;
        rewritten += op.newName;
        const newEnd = newStart + op.newName.length;
        delta += op.newName.length - (site.endIndex - site.startIndex);
        cursor = site.endIndex;
        replacedSites.push({ newStart, newEnd, expectedType: site.type });
        for (let line = site.startPosition.row + 1; line <= site.endPosition.row + 1; line++) {
          renamedLines.add(line);
        }
      }
      rewritten += source.slice(cursor);

      postTree = grammars.parse(path, rewritten);
      if (!postTree) {
        return reject(`Unable to re-parse rewritten ${path}`);
      }
      if (postTree.rootNode.hasError) {
        return reject(`Rewritten ${path} introduced syntax errors (rootNode.hasError)`);
      }

      const postLeafCount = countLeafTokens(postTree.rootNode);
      if (postLeafCount !== preLeafCount) {
        return reject(
          `Token count changed in ${path} (${preLeafCount} -> ${postLeafCount}); newName is not a single identifier token`,
        );
      }

      for (const site of replacedSites) {
        const postNode = postTree.rootNode.descendantForIndex(site.newStart, site.newEnd);
        if (
          !postNode ||
          postNode.startIndex !== site.newStart ||
          postNode.endIndex !== site.newEnd ||
          postNode.childCount !== 0 ||
          postNode.text !== op.newName ||
          !identifierTypes.has(postNode.type)
        ) {
          return reject(
            `Replaced token at offset ${site.newStart} in ${path} did not re-parse as a valid single identifier`,
          );
        }
      }

      outputs.set(path, textEncoder.encode(rewritten));
      filesTouched++;
      totalSitesRenamed += replacedSites.length;

      const pairs: LineMapping[] = [];
      for (let line = 1; line <= lineCount; line++) {
        pairs.push({
          srcLine: line,
          dstLine: line,
          kind: renamedLines.has(line) ? "renamed" : "preserved",
        });
      }
      if (pairs.length > 0) {
        lineMaps.push({ srcPath: path, dstPath: path, pairs });
      }
    } finally {
      preTree?.delete();
      postTree?.delete();
    }
  }

  return {
    ok: true,
    outputs,
    lineMaps,
    summary: {
      kind: "rename_id",
      filesTouched,
      sitesRenamed: totalSitesRenamed,
      preExistingTargetCount: totalPreExistingTargetCount,
    },
  };
};

/** Async convenience wrapper that warms grammars for all target paths before running applyRenameIdentifier. */
export const applyRenameIdentifierAsync = async (
  inputs: ReadonlyMap<RepoPath, Uint8Array | null>,
  op: RenameIdentifierOp,
  grammars: GrammarProvider,
): Promise<OpApplyResult | OpReject> => {
  await grammars.warm(op.targets.map((t) => t.path));
  return applyRenameIdentifier(inputs, op, grammars);
};
