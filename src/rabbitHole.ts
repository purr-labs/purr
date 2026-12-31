import { dirname, join, relative } from "node:path/posix";
import type {
  DefinitionCandidate,
  DefinitionCandidateKind,
  DiffFile,
  RabbitHoleAppearance,
  RabbitHoleConfidence,
  RabbitHoleDiffState,
  RabbitHoleDirection,
  RabbitHoleEdge,
  RabbitHoleEdgeBelowSummary,
  RabbitHoleEnclosingSymbol,
  RabbitHoleLineSpan,
  RabbitHolePayload,
  RabbitHoleReturnContext,
  RabbitHoleTarget,
  RabbitHoleTruncationCap,
} from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { isOid } from "@purr/scope";
import { identifierAt } from "@purr/symbols";

import { createCache, createDisposerScope, type Cache, type DisposerScope } from "./cache.ts";
import {
  findDefinitions,
  rankCandidateFiles,
  symbolPrStatus,
  type DefinitionLookupDeps,
} from "./definition.ts";
import { OutlineUnavailableError } from "./highlightService.ts";
import type { ServerBlobOutline, ServerOutlineSymbol } from "./symbols/extract.ts";
import {
  CONSTRUCTOR_METHOD_NAMES,
  type FlowAppearance,
  type FlowRawEdge,
  type FlowSliceResult,
  type FunctionParameter,
  type FunctionReturnEntry,
  type HighlightFlowEngineQuery,
  type HighlightFlowEngineResult,
  afterReceiver,
  argumentsTaken,
  isCalleeType,
  isOneOfAny,
  NO_PARAMETER,
  partsMeet,
  partTransfer,
  takenByName,
  type FileClasses,
  type FlowParamOrigin,
  type FlowReturnOrigin,
  type VerifiedCallSite,
  type VerifiedCallSiteCapture,
  type ValueType,
} from "./symbols/flow.ts";
import { grammarForLanguage } from "./highlight/policy.ts";
import type { ScopeResolveQuery, ScopeResolveResult } from "./symbols/scopes.ts";

const DEFAULT_MAX_CALL_CANDIDATES = 4;
const HARD_MAX_CALL_CANDIDATES = 48;
const DEFAULT_MAX_CALLSITE_FILES = 16;
const HARD_MAX_CALLSITE_FILES = 256;
const DEFAULT_BELOW_DEPTH = 4;
const DEFAULT_BELOW_SCOPES = 20;
const DEEP_BELOW_DEPTH = 8;
const DEEP_BELOW_SCOPES = 60;
const MAX_RETURN_STACK = 16;
const FLOW_CACHE_MAX_ENTRIES = 1000;
// `x = make()`, where `make` returns what another file's variable holds
const MAX_VALUE_TYPE_STEPS = 3;
/** How many related classes are looked at before giving up. */
const MAX_RELATED_CLASSES = 48;
/** In how many files a class's subclasses are looked for before giving up. */
const MAX_SUBCLASS_FILES = 48;
/** In how many files a Go type's method is looked for. */
const MAX_METHOD_FILES = 48;

// oxlint-disable-next-line purr/no-adhoc-state -- constant: callable definition candidate kinds
const CALLABLE_KINDS: ReadonlySet<DefinitionCandidateKind> = new Set([
  "function",
  "method",
  "class",
  "interface",
  "variable",
  "constant",
  "property",
  "field",
]);

type FindDefinitionsResult = Awaited<ReturnType<typeof findDefinitions>>;

interface RabbitHoleCompanionCaches {
  readonly callsites: Cache<string, VerifiedCallSite[] | null>;
  readonly returns: Cache<string, FunctionReturnEntry[] | null>;
  readonly parameters: Cache<string, FunctionParameter[] | null>;
  readonly valueTypes: Cache<string, ValueType[] | null>;
  readonly classes: Cache<string, FileClasses[] | null>;
  readonly defs: Cache<string, FindDefinitionsResult>;
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: maps each flowCache instance to its scope-bound companion createCache instances
const companionCachesByFlowCache = new WeakMap<
  Cache<string, FlowSliceResult | null>,
  RabbitHoleCompanionCaches
>();

const computeScopeDiffKey = (diffFiles: readonly DiffFile[], isLeft: boolean): string => {
  if (diffFiles.length === 0) return "noprdiff";
  const parts: string[] = [];
  for (const f of diffFiles) {
    const p = isLeft ? (f.oldPath ?? f.path ?? "") : (f.path ?? f.oldPath ?? "");
    const b = isLeft ? (f.oldBlob ?? "") : (f.newBlob ?? "");
    parts.push(`${p}\0${b}\0${f.status}`);
  }
  parts.sort();
  let hash = 0x811c9dc5;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return `prdiff:${diffFiles.length}:${hash >>> 0}`;
};

export const createRabbitHoleFlowCache = (
  scope: DisposerScope,
): Cache<string, FlowSliceResult | null> => {
  const sliceCache = createCache<string, FlowSliceResult | null>(
    {
      name: "rabbit-hole-flow-slice",
      invalidation: {
        on: "never",
        why: "AST flow slices are pure functions of immutable git blob oid, language, and cursor",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const callsites = createCache<string, VerifiedCallSite[] | null>(
    {
      name: "rabbit-hole-callsites",
      invalidation: {
        on: "never",
        why: "AST call sites are pure functions of immutable git blob oid, language, and target name",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const returns = createCache<string, FunctionReturnEntry[] | null>(
    {
      name: "rabbit-hole-returns",
      invalidation: {
        on: "never",
        why: "AST function returns are pure functions of immutable git blob oid, language, and line",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const parameters = createCache<string, FunctionParameter[] | null>(
    {
      name: "rabbit-hole-parameters",
      invalidation: {
        on: "never",
        why: "AST parameters are pure functions of immutable git blob oid, language, line, and callee type",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const valueTypes = createCache<string, ValueType[] | null>(
    {
      name: "rabbit-hole-value-types",
      invalidation: {
        on: "never",
        why: "The type a declaration gives is a pure function of immutable git blob oid, language, line, and name",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const classes = createCache<string, FileClasses[] | null>(
    {
      name: "rabbit-hole-classes",
      invalidation: {
        on: "never",
        why: "What a file says about its classes is a pure function of immutable git blob oid and language",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  const defs = createCache<string, FindDefinitionsResult>(
    {
      name: "rabbit-hole-defs",
      invalidation: {
        on: "never",
        why: "Definition lookups for an immutable commit, blob oid, and PR diff fingerprint are pure",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: FLOW_CACHE_MAX_ENTRIES,
    },
    { scope },
    (k) => k,
  );
  companionCachesByFlowCache.set(sliceCache, {
    callsites,
    returns,
    parameters,
    valueTypes,
    classes,
    defs,
  });
  return sliceCache;
};

const defaultFlowSliceCacheScope = createDisposerScope();
const defaultFlowSliceCache = createRabbitHoleFlowCache(defaultFlowSliceCacheScope);

export interface RabbitHoleRequest {
  readonly commit: string;
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly direction: RabbitHoleDirection;
  readonly onlyDirection?: boolean;
  readonly paramIndex?: number;
  readonly memberName?: string;
  readonly elementCarrier?: boolean;
  readonly transferLabel?: string;
  readonly returnTo?: RabbitHoleReturnContext;
  readonly returnStack?: readonly RabbitHoleReturnContext[];
  readonly isLeft?: boolean;
  readonly includeBelow?: boolean;
  readonly maxCallsiteFiles?: number;
  readonly maxCandidates?: number;
  readonly deepBelow?: boolean;
  readonly signal?: AbortSignal;
}

export interface RabbitHoleDeps {
  readonly fileText: (commit: string, path: string) => Promise<string | null>;
  /** As `DefinitionLookupDeps.filesExist`. */
  readonly filesExist?: DefinitionLookupDeps["filesExist"];
  readonly fileBlobOid?: (commit: string, path: string) => Promise<string | null>;
  readonly outlineFor: (
    commit: string,
    path: string,
    priority?: "foreground" | "background",
  ) => Promise<ServerBlobOutline | null>;
  readonly resolveFor: (
    commit: string,
    path: string,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
  ) => Promise<ScopeResolveResult | null>;
  readonly flowFor: (
    commit: string,
    path: string,
    query: HighlightFlowEngineQuery,
  ) => Promise<HighlightFlowEngineResult | null>;
  readonly grepFiles: (commit: string, word: string, signal?: AbortSignal) => Promise<string[]>;
  readonly scopeDiffFiles?: () => Promise<readonly DiffFile[]>;
  readonly flowCache?: Cache<string, FlowSliceResult | null>;
}

interface CrossFileCallSitesResult {
  readonly files: { path: string; sites: VerifiedCallSite[] }[];
  readonly totalCandidateFiles: number;
  readonly scannedFiles: number;
  readonly capped: boolean;
  readonly grepFailed: boolean;
}

interface InternalTraceContext {
  readonly diffFiles: readonly DiffFile[];
  readonly scopePaths: ReadonlySet<string>;
  readonly blobMemo: Map<string, Promise<string | null>>;
  readonly outlineMemo: Map<string, Promise<ServerBlobOutline | null>>;
  readonly sliceMemo: Map<string, Promise<FlowSliceResult | null>>;
  readonly callsitesMemo: Map<string, Promise<CrossFileCallSitesResult>>;
  readonly skipEdgesForBelow?: boolean;
  readonly belowDirectionFilter?: RabbitHoleDirection;
  readonly belowHasRawEdgesPayloads?: WeakSet<RabbitHolePayload>;
}

const mergeTruncationCap = (
  map: Map<string, RabbitHoleTruncationCap>,
  cap: RabbitHoleTruncationCap,
): void => {
  const key = `${cap.kind}:${cap.direction}`;
  const prev = map.get(key);
  if (!prev) {
    map.set(key, cap);
    return;
  }
  const scanned = Math.max(prev.scanned, cap.scanned);
  const total =
    prev.total !== undefined && cap.total !== undefined
      ? Math.max(prev.total, cap.total)
      : (prev.total ?? cap.total);
  const nextLimit =
    prev.nextLimit !== undefined && cap.nextLimit !== undefined
      ? Math.max(prev.nextLimit, cap.nextLimit)
      : (prev.nextLimit ?? cap.nextLimit);
  map.set(key, {
    kind: cap.kind,
    direction: cap.direction,
    scanned,
    ...(total !== undefined ? { total } : {}),
    ...(nextLimit !== undefined ? { nextLimit } : {}),
  });
};

const nextCallsiteLimit = (scanned: number, total: number): number | undefined => {
  const step =
    scanned < 64 ? 64 : scanned < HARD_MAX_CALLSITE_FILES ? HARD_MAX_CALLSITE_FILES : undefined;
  if (step === undefined) return undefined;
  const next = Math.min(step, total);
  return next > scanned ? next : undefined;
};

const nextCandidateLimit = (scanned: number, total: number): number | undefined => {
  if (total <= scanned) return undefined;
  const step =
    scanned < 16 ? 16 : scanned < HARD_MAX_CALL_CANDIDATES ? HARD_MAX_CALL_CANDIDATES : undefined;
  if (step === undefined) return undefined;
  const next = Math.min(step, total);
  return next > scanned ? next : undefined;
};

const makeScopeKey = (
  blobOrCommit: string,
  path: string,
  bindingName: string,
  member: string | undefined,
  enclosingStartLine: number | undefined,
  elementCarrier?: boolean,
): string =>
  `${blobOrCommit}:${path}:${bindingName}:${member ?? ""}:${enclosingStartLine ?? 0}:${elementCarrier ? "[]" : ""}`;

const shortFileName = (filePath: string): string => {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? filePath : filePath.slice(idx + 1);
};

const findDiffFile = (
  diffFiles: readonly DiffFile[],
  path: string,
  isLeft: boolean,
): DiffFile | undefined => {
  if (isLeft) {
    return (
      diffFiles.find((f) => f.oldPath === path) ??
      diffFiles.find((f) => f.path === path || f.displayPath === path)
    );
  }
  return (
    diffFiles.find((f) => f.path === path || f.displayPath === path) ??
    diffFiles.find((f) => f.oldPath === path)
  );
};

const findOutlineSymbolForEnclosing = (
  outline: ServerBlobOutline | null,
  enclosing: RabbitHoleEnclosingSymbol | undefined,
): ServerOutlineSymbol | null => {
  if (!outline || !enclosing) return null;
  let best: ServerOutlineSymbol | null = null;
  const walk = (syms: readonly ServerOutlineSymbol[]): void => {
    for (const sym of syms) {
      const bare = sym.bareName ?? sym.name;
      if (
        (sym.name === enclosing.name || bare === enclosing.name) &&
        sym.startLine <= enclosing.startLine &&
        sym.endLine >= enclosing.endLine
      ) {
        if (!best || sym.startLine >= best.startLine) {
          best = sym;
        }
      }
      if (sym.children.length > 0) walk(sym.children);
    }
  };
  walk(outline.symbols);
  return best;
};

interface DiffChangeRun {
  readonly delLines: readonly number[];
  readonly addLines: readonly number[];
  readonly delAnchorNewLine: number;
  readonly addAnchorOldLine: number;
}

interface ParsedDiffFileRuns {
  readonly runs: readonly DiffChangeRun[];
  readonly addLineToRun: ReadonlyMap<number, DiffChangeRun>;
  readonly delLineToRun: ReadonlyMap<number, DiffChangeRun>;
}

const parseDiffFileRuns = (diffFile: DiffFile): ParsedDiffFileRuns => {
  const runs: DiffChangeRun[] = [];
  const addLineToRun = new Map<number, DiffChangeRun>();
  const delLineToRun = new Map<number, DiffChangeRun>();

  for (const hunk of diffFile.hunks) {
    let oldCursor = hunk.oldStart;
    let newCursor = hunk.newStart;
    let curDel: number[] = [];
    let curAdd: number[] = [];
    let delAnchorNew = newCursor;
    let addAnchorOld = oldCursor;

    const flush = (): void => {
      if (curDel.length === 0 && curAdd.length === 0) return;
      const run: DiffChangeRun = {
        delLines: curDel,
        addLines: curAdd,
        delAnchorNewLine: curAdd.length > 0 ? curAdd[0]! : delAnchorNew,
        addAnchorOldLine: curDel.length > 0 ? curDel[0]! : addAnchorOld,
      };
      runs.push(run);
      for (const ln of curAdd) addLineToRun.set(ln, run);
      for (const ln of curDel) delLineToRun.set(ln, run);
      curDel = [];
      curAdd = [];
    };

    for (const hl of hunk.lines) {
      if (hl.type === "del") {
        if (curDel.length === 0 && curAdd.length === 0) {
          delAnchorNew = newCursor;
          addAnchorOld = oldCursor;
        } else if (curAdd.length > 0) {
          flush();
          delAnchorNew = newCursor;
          addAnchorOld = oldCursor;
        }
        const ln = hl.oldNumber ?? oldCursor;
        curDel.push(ln);
        oldCursor = ln + 1;
      } else if (hl.type === "add") {
        if (curDel.length === 0 && curAdd.length === 0) {
          delAnchorNew = newCursor;
          addAnchorOld = oldCursor;
        }
        const ln = hl.newNumber ?? newCursor;
        curAdd.push(ln);
        newCursor = ln + 1;
      } else if (hl.type === "context") {
        flush();
        oldCursor = (hl.oldNumber ?? oldCursor) + 1;
        newCursor = (hl.newNumber ?? newCursor) + 1;
      }
    }
    flush();
  }

  return { runs, addLineToRun, delLineToRun };
};

const toContiguousSpans = (side: "LEFT" | "RIGHT", lines: number[]): RabbitHoleLineSpan[] => {
  if (lines.length === 0) return [];
  const sorted = [...new Set(lines)].toSorted((a, b) => a - b);
  const spans: RabbitHoleLineSpan[] = [];
  let start = sorted[0]!;
  let end = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const ln = sorted[i]!;
    if (ln <= end + 1) {
      end = ln;
    } else {
      spans.push({ side, start, end });
      start = ln;
      end = ln;
    }
  }
  spans.push({ side, start, end });
  return spans;
};

const computeAppearanceDiff = (
  diffFile: DiffFile | undefined,
  parsedRuns: ParsedDiffFileRuns | null,
  line: number,
  statementRange: { readonly startLine: number; readonly endLine: number },
  isLeft: boolean,
): { readonly state: RabbitHoleDiffState; readonly footprint: RabbitHoleLineSpan[] } => {
  if (!diffFile) {
    return { state: "untouched", footprint: [] };
  }

  const startLine = Math.min(statementRange.startLine, statementRange.endLine);
  const endLine = Math.max(statementRange.startLine, statementRange.endLine);

  if (!isLeft && diffFile.status === "added") {
    return {
      state: "added",
      footprint: [{ side: "RIGHT", start: startLine, end: endLine }],
    };
  }
  if (isLeft && diffFile.status === "removed") {
    return {
      state: "deleted",
      footprint: [{ side: "LEFT", start: startLine, end: endLine }],
    };
  }
  if ((isLeft && diffFile.status === "added") || (!isLeft && diffFile.status === "removed")) {
    return { state: "untouched", footprint: [] };
  }

  if (!parsedRuns) {
    return { state: "context", footprint: [] };
  }

  let state: RabbitHoleDiffState = "context";
  if (!isLeft) {
    const hitRun = parsedRuns.addLineToRun.get(line);
    if (hitRun) {
      state = hitRun.delLines.length > 0 ? "modified" : "added";
    }
  } else {
    const hitRun = parsedRuns.delLineToRun.get(line);
    if (hitRun) {
      state = hitRun.addLines.length > 0 ? "modified" : "deleted";
    }
  }

  const leftFootprintLines: number[] = [];
  const rightFootprintLines: number[] = [];

  for (const run of parsedRuns.runs) {
    if (!isLeft) {
      const matchingAdds = run.addLines.filter((ln) => ln >= startLine && ln <= endLine);
      if (matchingAdds.length > 0) {
        rightFootprintLines.push(...matchingAdds);
        if (run.delLines.length > 0) {
          leftFootprintLines.push(...run.delLines);
        }
      } else if (
        run.addLines.length === 0 &&
        run.delLines.length > 0 &&
        startLine < endLine &&
        run.delAnchorNewLine > startLine &&
        run.delAnchorNewLine <= endLine
      ) {
        leftFootprintLines.push(...run.delLines);
      }
    } else {
      const matchingDels = run.delLines.filter((ln) => ln >= startLine && ln <= endLine);
      if (matchingDels.length > 0) {
        leftFootprintLines.push(...matchingDels);
        if (run.addLines.length > 0) {
          rightFootprintLines.push(...run.addLines);
        }
      } else if (
        run.delLines.length === 0 &&
        run.addLines.length > 0 &&
        startLine < endLine &&
        run.addAnchorOldLine > startLine &&
        run.addAnchorOldLine <= endLine
      ) {
        rightFootprintLines.push(...run.addLines);
      }
    }
  }

  const footprint: RabbitHoleLineSpan[] = [
    ...toContiguousSpans("LEFT", leftFootprintLines),
    ...toContiguousSpans("RIGHT", rightFootprintLines),
  ];

  return { state, footprint };
};

const computeEnclosingChanged = (
  diffFile: DiffFile | undefined,
  outline: ServerBlobOutline | null,
  enclosing: RabbitHoleEnclosingSymbol | undefined,
  appearances: readonly RabbitHoleAppearance[],
  isLeft: boolean,
): boolean => {
  if (!diffFile) return false;
  if (enclosing) {
    const outlineSym = findOutlineSymbolForEnclosing(outline, enclosing);
    const sym: ServerOutlineSymbol = outlineSym ?? {
      id: `${enclosing.kind}:${enclosing.name}:${enclosing.startLine}`,
      name: enclosing.name,
      kind:
        enclosing.kind === "variable" || enclosing.kind === "parameter"
          ? "constant"
          : enclosing.kind,
      startLine: enclosing.startLine,
      headerEndLine: enclosing.startLine,
      endLine: enclosing.endLine,
      children: [],
    };
    return symbolPrStatus(diffFile, sym, isLeft) !== "none";
  }
  return appearances.some((a) => a.diff.state !== "context" && a.diff.state !== "untouched");
};

const findConstructorLineInOutline = (
  outline: ServerBlobOutline | null,
  className: string,
  classLine: number,
): number | null => {
  if (!outline) return null;
  const walk = (syms: readonly ServerOutlineSymbol[]): number | null => {
    for (const sym of syms) {
      if (
        sym.kind === "class" &&
        (sym.name === className || sym.bareName === className) &&
        Math.abs(sym.startLine - classLine) <= 2
      ) {
        for (const child of sym.children) {
          const childName = child.bareName ?? child.name;
          if (
            childName === "constructor" ||
            childName === "__init__" ||
            childName === "new" ||
            childName === className
          ) {
            return child.startLine;
          }
        }
      }
      if (sym.children.length > 0) {
        const nested = walk(sym.children);
        if (nested !== null) return nested;
      }
    }
    return null;
  };
  return walk(outline.symbols);
};

const fileImportsFromPath = (
  outline: ServerBlobOutline | null,
  fromPath: string,
  targetPath: string,
  symbolName: string,
): boolean => {
  if (!outline?.imports) return false;
  const targetStem = targetPath.replace(/\.[^.]+$/, "");
  const fromDir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  for (const imp of outline.imports) {
    if (imp.imported !== symbolName && imp.local !== symbolName && imp.imported !== "*") continue;
    const src = imp.source;
    if (src.startsWith(".")) {
      const parts = fromDir ? fromDir.split("/") : [];
      for (const seg of src.split("/")) {
        if (seg === "." || seg === "") continue;
        if (seg === "..") parts.pop();
        else parts.push(seg);
      }
      const resolvedStem = parts.join("/").replace(/\.[^.]+$/, "");
      if (resolvedStem === targetStem || targetPath.startsWith(`${resolvedStem}/`)) {
        return true;
      }
    } else if (targetStem.endsWith(`/${src}`) || targetStem === src) {
      return true;
    }
  }
  return false;
};

const asGuesses = <T extends DefinitionCandidate>(found: readonly T[]): T[] =>
  found.map((c) => ({ ...c, match: "name" }));

interface ClassId {
  readonly path: string;
  readonly name: string;
}

// oxlint-disable-next-line purr/no-adhoc-state -- constant: grammars that have no classes
const GRAMMARS_WITHOUT_CLASSES: ReadonlySet<string> = new Set([
  "bash",
  "dockerfile",
  "graphql",
  "html",
  "ini",
  "json",
  "markdown",
  "markdown_inline",
  "sql",
  "toml",
  "xml",
  "yaml",
]);

/** Whether a file may declare a class, unlike a changelog that only mentions one. */
const mayDeclareClasses = (path: string): boolean => {
  const grammar = grammarForLanguage(languageFor(path) ?? null);
  return grammar !== null && !GRAMMARS_WITHOUT_CLASSES.has(grammar);
};

/** Whether the files of a folder share their names, and a type's methods are apart from it: Go. */
const hasFolderPackages = (path: string): boolean => languageFor(path) === "go";

interface GoModule {
  readonly path: string;
  readonly folder: string;
}

/** Where a Go package comes from, for the code that uses it. */
interface GoOrigin {
  readonly importPath: string;
  /** It is of the same module, or that one's copy of another. */
  readonly isOfModule: boolean;
}

interface Ancestors {
  /** Those in the project, by their keys. */
  readonly classes: ReadonlyMap<string, ClassId>;
  /** There are no others. */
  readonly isWhole: boolean;
}

/** Where a class may have several methods of one name, and inherit more. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: languages that choose a method by its arguments
const LANGUAGES_WITH_OVERLOADS: ReadonlySet<string> = new Set([
  "cpp",
  "csharp",
  "java",
  "kotlin",
  "swift",
]);

/** Whether a file may give an object another method of that name. */
const mayReplace = (file: FileClasses, method: string): boolean =>
  file.isOpen || file.replaceable.includes(method);

const classKey = ({ path, name }: ClassId): string => `${path}\0${name}`;

// oxlint-disable-next-line purr/no-adhoc-state -- constant: the kinds of a type's definition
const TYPE_KINDS: ReadonlySet<string> = new Set(["class", "interface", "type"]);

/** A method, and the type that has it. */
interface MethodCandidate extends DefinitionCandidate {
  readonly ownerName: string;
  readonly ownerKind: DefinitionCandidate["kind"];
}

const findMethodInOutline = (
  outline: ServerBlobOutline | null,
  filePath: string,
  className: string,
  methodName: string,
  diffFile: DiffFile | undefined,
  isLeft: boolean,
): MethodCandidate[] => {
  if (!outline || !className || !methodName) return [];
  const results: MethodCandidate[] = [];
  const walk = (syms: readonly ServerOutlineSymbol[]): void => {
    for (const sym of syms) {
      const symBare = sym.bareName ?? sym.name;
      if (
        (sym.kind === "class" || sym.kind === "interface" || sym.kind === "type") &&
        (sym.name === className || symBare === className)
      ) {
        for (const child of sym.children) {
          const childBare = child.bareName ?? child.name;
          if (childBare === methodName) {
            results.push({
              path: filePath,
              line: child.startLine,
              kind: child.kind,
              name: childBare,
              prStatus: symbolPrStatus(diffFile, child, isLeft),
              match: "member",
              ownerName: className,
              ownerKind: sym.kind,
            });
          }
        }
      } else if (
        (sym.kind === "method" || sym.kind === "function") &&
        symBare === methodName &&
        (sym.name.includes(`(${className})`) ||
          sym.name.includes(`(*${className})`) ||
          sym.name.startsWith(`${className}.`) ||
          sym.name.startsWith(`${className}::`))
      ) {
        results.push({
          path: filePath,
          line: sym.startLine,
          kind: sym.kind,
          name: symBare,
          prStatus: symbolPrStatus(diffFile, sym, isLeft),
          match: "member",
          ownerName: className,
          // Only a type of its own has methods outside of it.
          ownerKind: "class",
        });
      }
      if (sym.children.length > 0) walk(sym.children);
    }
  };
  walk(outline.symbols);
  return results;
};

const isConstructorOrigin = (fnName: string, className?: string): className is string =>
  Boolean(className && (CONSTRUCTOR_METHOD_NAMES.has(fnName) || fnName === className));

const traceRabbitHoleInternal = async (
  req: RabbitHoleRequest,
  deps: RabbitHoleDeps,
  sharedCtx?: InternalTraceContext,
): Promise<RabbitHolePayload> => {
  const isLeft = Boolean(req.isLeft);
  const side = isLeft ? "LEFT" : "RIGHT";
  const language = languageFor(req.path) ?? null;
  const flowCache = deps.flowCache ?? defaultFlowSliceCache;
  const effectiveMaxCallsiteFiles = Math.max(
    1,
    Math.min(
      HARD_MAX_CALLSITE_FILES,
      req.maxCallsiteFiles !== undefined && Number.isFinite(req.maxCallsiteFiles)
        ? Math.floor(req.maxCallsiteFiles)
        : DEFAULT_MAX_CALLSITE_FILES,
    ),
  );
  const effectiveMaxCandidates = Math.max(
    1,
    Math.min(
      HARD_MAX_CALL_CANDIDATES,
      req.maxCandidates !== undefined && Number.isFinite(req.maxCandidates)
        ? Math.floor(req.maxCandidates)
        : DEFAULT_MAX_CALL_CANDIDATES,
    ),
  );
  const maxBelowDepth = req.deepBelow ? DEEP_BELOW_DEPTH : DEFAULT_BELOW_DEPTH;
  const maxBelowScopes = req.deepBelow ? DEEP_BELOW_SCOPES : DEFAULT_BELOW_SCOPES;
  const activeStack: RabbitHoleReturnContext[] =
    req.returnStack && req.returnStack.length > 0
      ? req.returnStack.slice(0, MAX_RETURN_STACK)
      : req.returnTo
        ? [req.returnTo]
        : [];

  const diffFiles =
    sharedCtx?.diffFiles ??
    (deps.scopeDiffFiles
      ? await deps.scopeDiffFiles().catch((): readonly DiffFile[] => [])
      : ([] as readonly DiffFile[]));

  const scopePaths =
    sharedCtx?.scopePaths ??
    (() => {
      const s = new Set<string>();
      for (const f of diffFiles) {
        const p = isLeft ? (f.oldPath ?? f.path) : (f.path ?? f.oldPath);
        if (p) s.add(p);
      }
      return s;
    })();

  const blobMemo = sharedCtx?.blobMemo ?? new Map<string, Promise<string | null>>();
  const getBlobOid = (filePath: string): Promise<string | null> => {
    const existing = blobMemo.get(filePath);
    if (existing) return existing;
    const diffFile = findDiffFile(diffFiles, filePath, isLeft);
    const diffBlob = isLeft ? diffFile?.oldBlob : diffFile?.newBlob;
    if (diffBlob) {
      const p = Promise.resolve(diffBlob);
      blobMemo.set(filePath, p);
      return p;
    }
    const p = deps.fileBlobOid
      ? deps.fileBlobOid(req.commit, filePath).catch(() => null)
      : Promise.resolve(null);
    blobMemo.set(filePath, p);
    return p;
  };

  let crossTransient = false;
  const outlineMemo =
    sharedCtx?.outlineMemo ?? new Map<string, Promise<ServerBlobOutline | null>>();
  const getOutline = (
    filePath: string,
    priority: "foreground" | "background" = "foreground",
  ): Promise<ServerBlobOutline | null> => {
    const existing = outlineMemo.get(filePath);
    if (existing) return existing;
    const p = deps.outlineFor(req.commit, filePath, priority).catch((err: unknown) => {
      if (err instanceof OutlineUnavailableError) {
        crossTransient = true;
        return null;
      }
      throw err;
    });
    outlineMemo.set(filePath, p);
    return p;
  };

  const sliceMemo = sharedCtx?.sliceMemo ?? new Map<string, Promise<FlowSliceResult | null>>();
  const getFlowSlice = async (
    filePath: string,
    query: {
      line: number;
      column: number;
      paramIndex?: number;
      memberName?: string;
      elementCarrier?: boolean;
    },
    propagateErrors: boolean,
  ): Promise<FlowSliceResult | null> => {
    const memoKey = `${filePath}\0${query.line}\0${query.column}\0${query.paramIndex ?? ""}\0${query.memberName ?? ""}\0${query.elementCarrier ? "1" : ""}`;
    const existingMemo = sliceMemo.get(memoKey);
    if (existingMemo) {
      try {
        return await existingMemo;
      } catch (err) {
        if (propagateErrors) throw err;
        if (err instanceof OutlineUnavailableError) {
          crossTransient = true;
          return null;
        }
        throw err;
      }
    }

    const runLoad = async (): Promise<FlowSliceResult | null> => {
      const fileBlob = await getBlobOid(filePath);
      const fileLang = languageFor(filePath);
      const engineQuery: HighlightFlowEngineQuery = {
        mode: "slice",
        line: query.line,
        column: query.column,
        ...(query.paramIndex !== undefined ? { paramIndex: query.paramIndex } : {}),
        ...(query.memberName !== undefined ? { memberName: query.memberName } : {}),
        ...(query.elementCarrier ? { elementCarrier: true } : {}),
      };

      if (fileBlob && isOid(fileBlob) && fileLang) {
        const cacheKey = `${fileBlob}\0${fileLang}\0${query.line}\0${query.column}\0${query.paramIndex ?? ""}\0${query.memberName ?? ""}\0${query.elementCarrier ? "1" : ""}`;
        const answer = await flowCache.get(cacheKey, async () => {
          const res = await deps.flowFor(req.commit, filePath, engineQuery);
          return {
            kind: "ok",
            value: res?.mode === "slice" ? res.slice : null,
          };
        });
        return answer.value;
      }

      const res = await deps.flowFor(req.commit, filePath, engineQuery);
      return res?.mode === "slice" ? res.slice : null;
    };

    const promise = runLoad();
    sliceMemo.set(memoKey, promise);
    try {
      return await promise;
    } catch (err) {
      sliceMemo.delete(memoKey);
      if (propagateErrors) throw err;
      if (err instanceof OutlineUnavailableError) {
        crossTransient = true;
        return null;
      }
      throw err;
    }
  };

  const callsitesMemo =
    sharedCtx?.callsitesMemo ?? new Map<string, Promise<CrossFileCallSitesResult>>();

  const ctxForChildren: InternalTraceContext = {
    diffFiles,
    scopePaths,
    blobMemo,
    outlineMemo,
    sliceMemo,
    callsitesMemo,
  };

  const rootDiffFile = findDiffFile(diffFiles, req.path, isLeft);
  const rootBlob = await getBlobOid(req.path);

  const buildEmptyPayload = (symbolName = ""): RabbitHolePayload => {
    const bindingName = symbolName;
    const baseDisplay =
      req.memberName && bindingName ? `${bindingName}.${req.memberName}` : bindingName;
    const displayName = req.elementCarrier && baseDisplay ? `${baseDisplay}[]` : baseDisplay;
    return {
      scopeKey: makeScopeKey(
        rootBlob ?? req.commit,
        req.path,
        bindingName,
        req.memberName,
        0,
        req.elementCarrier,
      ),
      path: req.path,
      side,
      blob: rootBlob,
      language,
      binding: {
        name: bindingName,
        ...(req.memberName ? { member: req.memberName } : {}),
        ...(req.elementCarrier ? { elementCarrier: true } : {}),
        displayName,
        kind: "variable",
      },
      ...(req.transferLabel ? { transferLabel: req.transferLabel } : {}),
      enclosingChanged: false,
      fileInDiff: Boolean(rootDiffFile),
      appearances: [],
      initialAppearanceIndex: 0,
      complete: true,
    };
  };

  if (
    !Number.isInteger(req.line) ||
    req.line < 1 ||
    !Number.isInteger(req.column) ||
    !Number.isFinite(req.column) ||
    req.column < 0
  ) {
    return buildEmptyPayload();
  }

  const defDeps: DefinitionLookupDeps = {
    fileText: deps.fileText,
    ...(deps.filesExist ? { filesExist: deps.filesExist } : {}),
    outlineFor: (_commit, filePath) => getOutline(filePath, "foreground"),
    resolveFor: deps.resolveFor,
    grepFiles: deps.grepFiles,
    scopeDiffFiles: async () => diffFiles,
  };

  const [rootSlice, rootOutline] = await Promise.all([
    getFlowSlice(
      req.path,
      {
        line: req.line,
        column: req.column,
        ...(req.paramIndex !== undefined ? { paramIndex: req.paramIndex } : {}),
        ...(req.memberName !== undefined ? { memberName: req.memberName } : {}),
        ...(req.elementCarrier ? { elementCarrier: true } : {}),
      },
      true,
    ),
    getOutline(req.path, "foreground"),
  ]);

  if (!rootSlice) {
    const text = await deps.fileText(req.commit, req.path).catch(() => null);
    let fallbackSymbol = "";
    if (text !== null) {
      const rawLine = text.split(/\r?\n/)[req.line - 1] ?? "";
      fallbackSymbol = identifierAt(rawLine, req.column)?.name ?? "";
    }
    return buildEmptyPayload(fallbackSymbol);
  }

  const scopeKey = makeScopeKey(
    rootBlob ?? req.commit,
    req.path,
    rootSlice.focus.bindingName,
    rootSlice.focus.memberName,
    rootSlice.focus.scopeStartLine,
    rootSlice.focus.elementCarrier,
  );

  const companionCaches = companionCachesByFlowCache.get(flowCache);
  const scopeDiffKey = computeScopeDiffKey(diffFiles, isLeft);

  let complete = !rootSlice.hasBlankedLines;
  const defMemo = new Map<string, Promise<FindDefinitionsResult>>();
  const findDefsMemo = (targetPath: string, line: number, column: number) => {
    const key = `${targetPath}:${line}:${column}`;
    const existing = defMemo.get(key);
    if (existing) return existing;
    const load = (signal?: AbortSignal) =>
      findDefinitions(
        {
          commit: req.commit,
          path: targetPath,
          line,
          column,
          isLeft,
          ...(signal ? { signal } : {}),
        },
        defDeps,
      );
    const p =
      companionCaches && rootBlob && isOid(rootBlob)
        ? companionCaches.defs
            .get(
              `${req.commit}\0${rootBlob}\0${isLeft ? "L" : "R"}\0${scopeDiffKey}\0${targetPath}\0${line}\0${column}`,
              // Another trace may be waiting for this too, so this one's reader leaving stops
              // nothing here.
              async () => {
                const res = await load();
                return res.transient ? { kind: "failure", value: res } : { kind: "ok", value: res };
              },
            )
            .then((answer) => answer.value)
        : load(req.signal);
    defMemo.set(key, p);
    return p;
  };

  /**
   * What a whole file is asked for, kept for good; null, and asked for again, if the worker
   * failed. A file it has no answer for by its nature gives an empty one.
   */
  const askFile = async <T>(
    cache: Cache<string, T[] | null> | undefined,
    filePath: string,
    key: string,
    query: HighlightFlowEngineQuery,
    read: (res: HighlightFlowEngineResult) => T[] | null,
  ): Promise<T[] | null> => {
    const load = async (): Promise<T[] | null> => {
      try {
        const res = await deps.flowFor(req.commit, filePath, query);
        return (res && read(res)) ?? [];
      } catch (err: unknown) {
        if (err instanceof OutlineUnavailableError) return null;
        throw err;
      }
    };
    const fileBlob = await getBlobOid(filePath);
    const fileLang = languageFor(filePath);
    const value =
      cache && fileBlob && isOid(fileBlob) && fileLang
        ? (
            await cache.get(`${fileBlob}\0${fileLang}\0${key}`, async () => {
              const loaded = await load();
              return { kind: loaded ? "ok" : "failure", value: loaded };
            })
          ).value
        : await load();
    if (!value) crossTransient = true;
    return value;
  };

  const getCallSitesInFile = async (
    filePath: string,
    fnName: string,
    className?: string,
  ): Promise<VerifiedCallSite[]> => {
    const isCtor = isConstructorOrigin(fnName, className);
    const sites = await askFile(
      companionCaches?.callsites,
      filePath,
      `${fnName}\0${isCtor ? className : ""}`,
      {
        mode: "callsites",
        targetName: isCtor ? className : fnName,
        ...(isCtor ? { targetClassName: className } : {}),
      },
      (res) => (res.mode === "callsites" ? res.callsites : null),
    );
    // A constructor called `new` is reached as `Row.new(…)`. `Row(…)` is something
    // else of that name: a tuple struct, or a variant such as `Event.Row(…)`.
    return (sites ?? []).filter((s) => !(isCtor && fnName === "new") || s.calleeName === "new");
  };

  const getReturnsInFile = async (
    filePath: string,
    fnLine: number,
  ): Promise<FunctionReturnEntry[]> =>
    (await askFile(
      companionCaches?.returns,
      filePath,
      `${fnLine}`,
      { mode: "returns", line: fnLine },
      (res) => (res.mode === "returns" ? res.returns : null),
    )) ?? [];

  const getParametersInFile = async (
    filePath: string,
    fnLine: number,
    calleeTypeName: string | undefined,
  ): Promise<FunctionParameter[]> =>
    (await askFile(
      companionCaches?.parameters,
      filePath,
      `${fnLine}\0${calleeTypeName ?? ""}`,
      { mode: "parameters", line: fnLine, ...(calleeTypeName ? { calleeTypeName } : {}) },
      (res) => (res.mode === "parameters" ? res.parameters : null),
    )) ?? [];

  const getValueType = async (
    filePath: string,
    line: number,
    name: string,
    index = 0,
  ): Promise<ValueType | undefined> =>
    (
      await askFile(
        companionCaches?.valueTypes,
        filePath,
        `${line}\0${name}\0${index}`,
        { mode: "valueType", line, name, index },
        (res) => (res.mode === "valueType" && res.valueType ? [res.valueType] : null),
      )
    )?.[0];

  const getFieldType = async (
    filePath: string,
    className: string,
    name: string,
    line: number,
  ): Promise<ValueType | undefined> =>
    (
      await askFile(
        companionCaches?.valueTypes,
        filePath,
        `field\0${className}\0${name}\0${line}`,
        { mode: "fieldType", className, name, line },
        (res) => (res.mode === "fieldType" && res.valueType ? [res.valueType] : null),
      )
    )?.[0];

  /**
   * The methods called `methodName` of the type that `type` names in `filePath`. The name
   * may also be a value's or a function's, which is then followed to where its type is written.
   * `total` is more than are looked at if a lookup on the way gave too many.
   */
  const findMethods = async (
    filePath: string,
    type: ValueType,
    methodName: string,
    stepsLeft = MAX_VALUE_TYPE_STEPS,
  ): Promise<{
    found: MethodCandidate[];
    total: number;
    isComplete: boolean;
    isAssumed: boolean;
  }> => {
    // `Client.create()` is only taken to give a `Client`; `Client.new()` does.
    let isAssumed = type.from === "factory";
    let total = 0;
    let isComplete = true;
    const follow = async (path: string, next: ValueType): Promise<MethodCandidate[]> => {
      const inner = await findMethods(path, next, methodName, stepsLeft - 1);
      total = Math.max(total, inner.total);
      isComplete &&= inner.isComplete;
      isAssumed ||= inner.isAssumed;
      return inner.found;
    };
    const [field, ...fieldsLeft] = type.fields ?? [];
    /** None if the field may also hold something whose method is another. */
    const methodsOfField = async (path: string, held: ValueType): Promise<MethodCandidate[]> => {
      const { isDeclared = true, isOpen = false, others = [] } = held.field ?? {};
      isAssumed ||= !isDeclared;
      // `this.client.fetch = other.fetch` beside the field changes what it holds.
      const file = await getClasses(path);
      isAssumed ||= !file || mayReplace(file, methodName);
      const isReplaced = file?.replaceable.includes(methodName) === true;
      let isSure = !isOpen && !isReplaced && held.from !== "factory";
      const methods = await follow(path, { ...held, fields: fieldsLeft });
      if (methods.length === 0) return [];
      const keyOf = (m: MethodCandidate): string => `${m.path}\0${m.line}\0${m.ownerName}`;
      const ours = methods.map(keyOf).toSorted().join();
      for (const other of others) {
        const { found, ...rest } = await findMethods(
          path,
          { ...other, fields: fieldsLeft },
          methodName,
          stepsLeft - 1,
        );
        const isTold =
          rest.isComplete &&
          !rest.isAssumed &&
          found.length > 0 &&
          found.length === rest.total &&
          found.every((m) => m.match !== "name");
        // What a function gives may be of the declared type; another type that is named isn't.
        const isUnknown = !isTold && other.from === "call";
        if (isUnknown ? !isDeclared : found.map(keyOf).toSorted().join() !== ours) return [];
        // It is no surer than the least sure of them.
        isSure &&= isTold;
        isAssumed ||= rest.isAssumed;
      }
      return isSure ? methods : asGuesses(methods);
    };
    const methodsIn = async (
      path: string,
      typeName: string,
      line: number,
    ): Promise<MethodCandidate[]> => {
      if (field !== undefined) {
        const next = stepsLeft > 0 ? await getFieldType(path, typeName, field, line) : undefined;
        return next ? methodsOfField(path, next) : [];
      }
      return findMethodInOutline(
        path === req.path ? rootOutline : await getOutline(path, "foreground"),
        path,
        typeName,
        methodName,
        findDiffFile(diffFiles, path, isLeft),
        isLeft,
      );
    };
    /** Whether two files are of one Go package. The tests of `package p_test` are apart, in the same folder. */
    const isInPackage = async (path: string, of: string): Promise<boolean> => {
      if (!hasFolderPackages(path) || dirname(path) !== dirname(of)) return false;
      if (path === of) return true;
      const [a, b] = await Promise.all([getClasses(path), getClasses(of)]);
      return !a || !b || a.packageName === b.packageName;
    };
    /** A Go type's methods may be in any file of its package. */
    const methodsBeside = async (path: string, typeName: string): Promise<MethodCandidate[]> => {
      if (!hasFolderPackages(path) || field !== undefined) return [];
      // One that embeds another may get the method from that, and have its own on some systems only.
      const types = (await getClasses(path))?.classes.filter((c) => c.name === typeName) ?? [];
      const [only] = types;
      if (types.length !== 1 || !only || only.isUnclear || only.bases.length > 0) return [];
      const beside = await namingOnce(methodName, async () => {
        try {
          return await deps.grepFiles(req.commit, methodName, req.signal);
        } catch (err: unknown) {
          if (req.signal?.aborted) throw err;
          return null;
        }
      });
      const inFolder = beside?.filter(
        (p) => p !== path && hasFolderPackages(p) && dirname(p) === dirname(path),
      );
      if (!inFolder || inFolder.length > MAX_METHOD_FILES) {
        complete = false;
        return [];
      }
      const methodsOfPackage = async (p: string): Promise<MethodCandidate[]> => {
        const methods = await methodsIn(p, typeName, 0);
        return methods.length > 0 && (await isInPackage(p, path)) ? methods : [];
      };
      return (await Promise.all(inFolder.map(methodsOfPackage))).flat();
    };
    const own = type.elsewhere ? [] : await methodsIn(filePath, type.name, type.line);
    if (own.length > 0) {
      return { found: own, total: Math.max(total, own.length), isComplete, isAssumed };
    }

    const defs = await findDefsMemo(filePath, type.line, type.column);
    if (defs.transient) crossTransient = true;
    if (!defs.complete) complete = false;
    const { imported } = type;
    const origins = await Promise.all(
      defs.candidates.map(async (c) => (imported ? originOf(c.path, filePath) : null)),
    );
    // Without a `go.mod`, what a path means isn't known.
    const isOutside = imported !== undefined && origins.every((o) => o !== null);
    const isImported = async (path: string, i: number): Promise<boolean> =>
      imported?.paths.includes(origins[i]?.importPath ?? "") === true &&
      (!imported.packageName || (await getClasses(path))?.packageName === imported.packageName);
    // A plain name in Go is one of the same package, and `sdk.Client` one of the package it imports.
    const isNear = await Promise.all(
      defs.candidates.map(
        async (c, i) =>
          // A name alone is never a method's or a field's.
          !/^(?:method|field|property)$/.test(c.kind) &&
          (imported
            ? await isImported(c.path, i)
            : type.isInFolder === true && (await isInPackage(c.path, filePath))),
      ),
    );
    const isSure = origins.every((o, i) => !isNear[i] || !imported || o?.isOfModule === true);
    const near = defs.candidates.filter((_, i) => isNear[i]);
    // Go shows a name with a small letter to no other folder, and an import says which one it means.
    const isPrivate = type.isInFolder === true && !/^\p{Lu}/u.test(type.name);
    const candidates = near.length > 0 || isPrivate || isOutside ? near : defs.candidates;
    // One of several that only share the name may be meant, and so may one that isn't found.
    const isProven = (c: DefinitionCandidate): boolean =>
      c.match !== "name" ||
      (near.length === 1 && isSure) ||
      (!type.elsewhere && !type.from && candidates.length === 1);
    if (candidates.length > effectiveMaxCandidates) total = Math.max(total, candidates.length);
    isComplete &&= defs.complete;
    const methodsOf = async (cand: DefinitionCandidate): Promise<MethodCandidate[]> => {
      if (cand.kind === "class" || cand.kind === "interface" || cand.kind === "type") {
        // `import { Pot as Client }` leads to a type of another name.
        const inFile = await methodsIn(cand.path, cand.name, cand.line);
        const methods = inFile.length > 0 ? inFile : await methodsBeside(cand.path, cand.name);
        return isProven(cand) ? methods : asGuesses(methods);
      }
      // `x = f()` has the type that `f` returns, and `x` in `x.m()` the one it is declared with.
      const isCallable = cand.kind === "function" || cand.kind === "method";
      const isFollowed = type.from === "call" ? isCallable : !type.from && !isCallable;
      if (!isFollowed || cand.kind === "parameter" || stepsLeft === 0) return [];
      const next = await getValueType(cand.path, cand.line, cand.name, type.index);
      // `const Client = class { … }` is a type too.
      if (!next) return isCallable ? [] : methodsIn(cand.path, type.name, cand.line);
      const found = await follow(cand.path, {
        ...next,
        ...(type.fields ? { fields: type.fields } : {}),
      });
      return isProven(cand) ? found : asGuesses(found);
    };
    const perCandidate = await Promise.all(
      candidates.slice(0, effectiveMaxCandidates).map(methodsOf),
    );
    // One that only shares the name may be the right one, so all of them must have the method.
    const isUnsaid = candidates.some((c, i) => c.match === "name" && perCandidate[i]?.length === 0);
    const found = perCandidate.flat().filter((c) => !isUnsaid || c.match !== "name");
    return { found, total: Math.max(total, found.length), isComplete, isAssumed };
  };

  /** What a file says about its classes, or null if it couldn't be read as a whole. */
  const getClasses = async (filePath: string): Promise<FileClasses | null> =>
    (
      await askFile(companionCaches?.classes, filePath, "", { mode: "classes" }, (res) =>
        res.mode === "classes" && res.file ? [res.file] : null,
      )
    )?.[0] ?? null;

  // One trace asks the same of many calls, so each question is answered once.
  const once = <T>(): ((key: string, load: () => Promise<T>) => Promise<T>) => {
    // oxlint-disable-next-line purr/no-adhoc-state -- controller: lives as long as this one request
    const asked = new Map<string, Promise<T>>();
    return (key, load) => {
      const answer = asked.get(key) ?? load();
      asked.set(key, answer);
      return answer;
    };
  };
  const namingOnce = once<string[] | null>();
  const moduleOnce = once<GoModule | null>();
  const methodsOnce = once<Awaited<ReturnType<typeof findMethods>>>();
  const ancestorsOnce = once<Ancestors | null>();
  const belowOnce = once<ClassId[] | null>();
  const relatedOnce = once<boolean>();

  /** The Go module that `folder` is in: the nearest `go.mod` says. */
  const moduleOf = (folder: string): Promise<GoModule | null> =>
    moduleOnce(folder, async () => {
      const file = await deps.fileText(req.commit, join(folder, "go.mod"));
      const path = file && /^\s*module\s+"?([^\s"]+)/m.exec(file)?.[1];
      if (path) return { path, folder };
      return folder === "." ? null : moduleOf(dirname(folder));
    });
  /** What Go code in the file `user` imports the package of `path` by, if it can; null if that isn't known. */
  const originOf = async (path: string, user: string): Promise<GoOrigin | null> => {
    const none = { importPath: "", isOfModule: false };
    if (!hasFolderPackages(path)) return none;
    const folder = dirname(path);
    const own = await moduleOf(dirname(user));
    // Only its own module uses a `vendor` folder.
    const [, holder, vendored] = /^(?:(.*)\/)?vendor\/(.+)$/.exec(folder) ?? [];
    if (vendored)
      return own?.folder === (holder ?? ".") ? { importPath: vendored, isOfModule: true } : none;
    const module = await moduleOf(folder);
    if (!module) return null;
    // Whether another module of the project is used, or a published one, isn't looked up.
    return {
      importPath: join(module.path, relative(module.folder, folder)),
      isOfModule: module.folder === own?.folder,
    };
  };

  /** All that a class extends, directly or not; null if that isn't known. */
  const ancestorsOf = async (start: ClassId): Promise<Ancestors | null> =>
    ancestorsOnce(classKey(start), async () => {
      const found = new Map([[classKey(start), start]]);
      let isWhole = true;
      for (const { path, name } of found.values()) {
        // A Go type extends none.
        if (hasFolderPackages(path)) continue;
        const file = await getClasses(path);
        if (!file) return null;
        const own = file.classes.filter((c) => c.name === name);
        const isRenamed = (as: string): boolean => file.renames.some(({ to }) => to === as);
        if (own.length === 0 || own.some((c) => c.isUnclear) || found.size > MAX_RELATED_CLASSES)
          return null;
        for (const base of own.flatMap((c) => c.bases)) {
          const defs = await findDefsMemo(path, base.line, base.column);
          if (defs.transient) crossTransient = true;
          if (!defs.complete) return null;
          // A type that isn't in the project extends none that is.
          const { candidates } = defs;
          if (candidates.length === 0 && isRenamed(base.name)) return null;
          if (candidates.length === 0) isWhole = false;
          if (candidates.length > 0 && !candidates.some((c) => TYPE_KINDS.has(c.kind))) return null;
          for (const c of candidates) found.set(classKey(c), { path: c.path, name: c.name });
        }
      }
      found.delete(classKey(start));
      return { classes: found, isWhole };
    });

  /** The classes that may extend `className`, directly or not; null if that isn't known. */
  const classesBelow = async (className: string): Promise<ClassId[] | null> =>
    belowOnce(className, async () => {
      if (hasFolderPackages(req.path)) return [];
      const below = new Map<string, ClassId>();
      const names = new Set([className]);
      const paths = new Set([req.path]);
      for (const name of names) {
        let naming: string[];
        try {
          naming = (await deps.grepFiles(req.commit, name, req.signal)).filter(mayDeclareClasses);
        } catch (err: unknown) {
          if (req.signal?.aborted) throw err;
          complete = false;
          return null;
        }
        for (const path of naming) paths.add(path);
        if (paths.size > MAX_SUBCLASS_FILES || names.size > MAX_RELATED_CLASSES) return null;
        const files = await Promise.all(
          [...new Set([req.path, ...naming])].map(async (path) => ({
            path,
            file: await getClasses(path),
          })),
        );
        for (const { path, file } of files) {
          if (!file) return null;
          // The name that another file knows the class by.
          for (const { from, to } of file.renames) if (from === name) names.add(to);
          for (const c of file.classes) {
            if (!c.isUnclear && !c.bases.some((b) => b.name === name)) continue;
            below.set(classKey({ path, name: c.name }), { path, name: c.name });
            names.add(c.name);
          }
        }
      }
      return [...below.values()];
    });

  /**
   * Whether a value that is said to be of `owner`'s type may call the traced method of `ours`
   * instead: only for two classes that are known to have nothing in common is it false.
   */
  const mayReachOurs = async (ours: ClassId, method: MethodCandidate): Promise<boolean> => {
    // An interface may be implemented without saying so, and a field may hold any function.
    if (method.ownerKind !== "class") return true;
    if (method.kind !== "method" && method.kind !== "function") return true;
    const owner = { path: method.path, name: method.ownerName };
    const file = await getClasses(owner.path);
    if (!file || mayReplace(file, method.name)) return true;
    const isProtocol = file.classes.some(
      (c) => c.name === owner.name && c.bases.some((b) => b.name === "Protocol"),
    );
    if (isProtocol) return true;
    const mayExtend = async (c: ClassId, other: ClassId): Promise<boolean> =>
      (await ancestorsOf(c))?.classes.has(classKey(other)) ?? true;
    // `owner` may add an overload to the method that it inherits from `ours`.
    if ((await mayExtend(ours, owner)) || (await mayExtend(owner, ours))) return true;
    // `class Both(Ours, Other)` calls our method where `Other` calls its own.
    const below = await classesBelow(ours.name);
    if (!below) return true;
    return (await Promise.all(below.map((c) => mayExtend(c, owner)))).includes(true);
  };

  /** Whether a call of `ours`' method may mean one of the same name that it inherits. */
  const mayBeOverload = async (ours: ClassId, methodName: string): Promise<boolean> => {
    if (!language || !LANGUAGES_WITH_OVERLOADS.has(language)) return false;
    const ancestors = await ancestorsOf(ours);
    // A class from outside the project may have any method.
    if (!ancestors?.isWhole) return true;
    const inherited = await Promise.all(
      [...ancestors.classes.values()].map(async ({ path, name }) =>
        findMethodInOutline(
          await getOutline(path, "foreground"),
          path,
          name,
          methodName,
          undefined,
          isLeft,
        ),
      ),
    );
    return inherited.some((methods) => methods.length > 0);
  };

  const isCallsiteExact = (
    callerPath: string,
    callerOutline: ServerBlobOutline | null,
    site: VerifiedCallSite,
    originInfo: {
      readonly fnName: string;
      readonly isMethod: boolean;
      readonly className?: string;
    },
  ): boolean => {
    const isCtor = isConstructorOrigin(originInfo.fnName, originInfo.className);
    if (callerPath === req.path) {
      if (!originInfo.isMethod || isCtor) return true;
      return (
        !site.receiverName ||
        site.receiverName === "this" ||
        site.receiverName === "self" ||
        site.receiverName === "$this" ||
        (Boolean(originInfo.className) && site.receiverName === originInfo.className)
      );
    }
    const importSym = isConstructorOrigin(originInfo.fnName, originInfo.className)
      ? originInfo.className
      : originInfo.fnName;
    return fileImportsFromPath(callerOutline, callerPath, req.path, importSym);
  };

  /**
   * How sure it is that a call reaches the method `origin`, or null if it is another type's.
   * "exact" means that it is the method of the type that the receiver is said to be of: a class
   * that extends that type may still replace it.
   */
  const reachOf = async (
    callerPath: string,
    callerOutline: ServerBlobOutline | null,
    site: VerifiedCallSite,
    origin: FlowParamOrigin | FlowReturnOrigin,
  ): Promise<RabbitHoleConfidence | null> => {
    const { fnName, className } = origin;
    const isCtor = isConstructorOrigin(fnName, className);
    if (origin.isMethod && className && !isCtor && site.receiverType) {
      const type = site.receiverType;
      const { found, total, isComplete, isAssumed } = await methodsOnce(
        JSON.stringify([callerPath, fnName, type]),
        () => findMethods(callerPath, type, fnName),
      );
      const isKnown =
        isComplete &&
        total === found.length &&
        !isAssumed &&
        found.every((m) => m.match !== "name");
      const ours = { path: req.path, name: className };
      if (found.some((m) => m.path === ours.path && m.ownerName === ours.name)) {
        return isKnown && found.length === 1 && !(await mayBeOverload(ours, fnName))
          ? "exact"
          : "heuristic";
      }
      if (found.length > 0) {
        if (!isKnown) return "heuristic";
        // `api.fetch = other.fetch` before the call.
        const caller = await getClasses(callerPath);
        if (!caller || mayReplace(caller, fnName)) return "heuristic";
        const mayBeOurs = await Promise.all(
          found.map((m) =>
            relatedOnce(JSON.stringify([ours, m.path, m.ownerName, m.name, m.kind]), () =>
              mayReachOurs(ours, m),
            ),
          ),
        );
        return mayBeOurs.includes(true) ? "heuristic" : null;
      }
    }
    return isCallsiteExact(callerPath, callerOutline, site, origin) ? "exact" : "heuristic";
  };

  const runCrossFileCallSites = async (
    fnName: string,
    className?: string,
  ): Promise<CrossFileCallSitesResult> => {
    const isCtor = isConstructorOrigin(fnName, className);
    const grepWord = isCtor ? className : fnName;
    const memoKey = `${req.path}\0${fnName}\0${isCtor ? className : ""}\0${effectiveMaxCallsiteFiles}`;
    const existing = callsitesMemo.get(memoKey);
    if (existing) return existing;

    const load = async (): Promise<CrossFileCallSitesResult> => {
      const results: { path: string; sites: VerifiedCallSite[] }[] = [];

      const sameFileSites = await getCallSitesInFile(req.path, fnName, className);
      if (sameFileSites.length > 0) {
        results.push({ path: req.path, sites: sameFileSites });
      }

      let grepFailed = false;
      let grepped: string[] = [];
      try {
        grepped = await deps.grepFiles(req.commit, grepWord, req.signal);
      } catch (err: unknown) {
        callsitesMemo.delete(memoKey);
        if (req.signal?.aborted) {
          throw err;
        }
        grepFailed = true;
      }
      const ranked = rankCandidateFiles({
        currentPath: req.path,
        greppedFiles: grepped,
        directImportPaths: [],
        starExportPaths: [],
        scopePaths,
      });
      const capped = ranked.slice(0, effectiveMaxCallsiteFiles);
      const crossResults = await Promise.all(
        capped.map(async (filePath) => ({
          path: filePath,
          sites: await getCallSitesInFile(filePath, fnName, className),
        })),
      );
      for (const entry of crossResults) {
        if (entry.sites.length > 0) results.push(entry);
      }
      if (grepFailed) {
        callsitesMemo.delete(memoKey);
      }
      return {
        files: results,
        totalCandidateFiles: ranked.length,
        scannedFiles: capped.length,
        capped: ranked.length > effectiveMaxCallsiteFiles,
        grepFailed,
      };
    };

    const p = load().catch((err: unknown) => {
      callsitesMemo.delete(memoKey);
      throw err;
    });
    callsitesMemo.set(memoKey, p);
    return p;
  };

  const resolveRawEdge = async (
    rawEdge: FlowRawEdge,
  ): Promise<{ edges: Omit<RabbitHoleEdge, "id">[]; truncations: RabbitHoleTruncationCap[] }> => {
    const out: Omit<RabbitHoleEdge, "id">[] = [];
    const truncations: RabbitHoleTruncationCap[] = [];

    const pushEdge = (edge: Omit<RabbitHoleEdge, "id">): void => {
      out.push(edge);
    };

    const recordCandidateTruncation = (totalMatching: number, defComplete: boolean): void => {
      const nextLimit = nextCandidateLimit(effectiveMaxCandidates, totalMatching);
      truncations.push({
        kind: "definition_candidates",
        direction: rawEdge.direction,
        scanned: Math.min(totalMatching, effectiveMaxCandidates),
        ...(defComplete ? { total: totalMatching } : {}),
        ...(nextLimit !== undefined ? { nextLimit } : {}),
      });
    };

    const recordCallsiteTruncation = (res: CrossFileCallSitesResult): void => {
      const nextLimit = nextCallsiteLimit(effectiveMaxCallsiteFiles, res.totalCandidateFiles);
      truncations.push({
        kind: "callsite_files",
        direction: rawEdge.direction,
        scanned: res.scannedFiles,
        total: res.totalCandidateFiles,
        ...(nextLimit !== undefined ? { nextLimit } : {}),
      });
    };

    // 1. Outgoing or incoming call (`down` call arg / `up` RHS call return)
    if (
      rawEdge.targetKind === "call" &&
      rawEdge.calleeLine !== undefined &&
      rawEdge.calleeColumn !== undefined
    ) {
      let callableCandidates: DefinitionCandidate[] = [];

      // A call reaches one method, so each of several is a guess.
      const asGuessesIfSeveral = (found: DefinitionCandidate[]): DefinitionCandidate[] =>
        found.length > 1 ? asGuesses(found) : found;
      if (rawEdge.receiverType && rawEdge.calleeName) {
        const { found, total, isComplete } = await findMethods(
          req.path,
          rawEdge.receiverType,
          rawEdge.calleeName,
        );
        if (found.length > 0 && (total > effectiveMaxCandidates || !isComplete)) {
          complete = false;
          recordCandidateTruncation(total, isComplete);
        }
        callableCandidates = asGuessesIfSeveral(found).slice(0, effectiveMaxCandidates);
      }

      if (callableCandidates.length === 0) {
        const defPayload = await findDefsMemo(req.path, rawEdge.calleeLine, rawEdge.calleeColumn);
        if (defPayload.transient) crossTransient = true;
        if (!defPayload.complete) complete = false;

        const allCallable = defPayload.candidates.filter((c: DefinitionCandidate) =>
          CALLABLE_KINDS.has(c.kind),
        );
        if (allCallable.length > effectiveMaxCandidates || !defPayload.complete) {
          complete = false;
          recordCandidateTruncation(allCallable.length, defPayload.complete);
        }
        callableCandidates = allCallable.slice(0, effectiveMaxCandidates);
      }

      if (callableCandidates.length === 0) {
        return { edges: out, truncations };
      }

      if (rawEdge.direction === "down") {
        const downEdges = await Promise.all(
          callableCandidates.map(async (cand): Promise<Omit<RabbitHoleEdge, "id">[]> => {
            const [targetOutline, targetBlob] = await Promise.all([
              getOutline(cand.path, "foreground"),
              getBlobOid(cand.path),
            ]);
            let targetLine = cand.line;
            if (cand.kind === "class") {
              const ctorLine = findConstructorLineInOutline(targetOutline, cand.name, cand.line);
              if (ctorLine !== null) targetLine = ctorLine;
            }

            // A callback's argument is the only one the edge knows of.
            const argIndex = rawEdge.argIndex ?? 0;
            const argParts = rawEdge.argParts ?? [{ index: argIndex }];
            const arg = rawEdge.argParts ? argIndex : 0;
            const parameters = await getParametersInFile(
              cand.path,
              targetLine,
              rawEdge.calleeTypeName,
            );
            // The one name it goes by: its own, or that of the traced entry of `**named`.
            const isDict = "exceptKeys" in argParts[arg]! && !isOneOfAny(argParts[arg]);
            const name = rawEdge.keywordName ?? (isDict ? rawEdge.memberName : undefined);
            const taking = parameters.flatMap((param) => {
              const takes = name ? takenByName(param.takes, name) : param.takes;
              const hit = argumentsTaken(argParts, takes).find((t) => t.arg === arg);
              return hit ? [{ param, transfer: partTransfer(argParts[arg], hit.taken), hit }] : [];
            });

            const edgeInto = async (
              into: (typeof taking)[number] | undefined,
            ): Promise<Omit<RabbitHoleEdge, "id">> => {
              const memberName = into?.param.takes.some((t) => "exceptKeys" in t)
                ? name
                : into && isDict
                  ? undefined
                  : rawEdge.memberName;
              // `f(...items)` passes the items, and `...rest` makes a list of what it takes.
              const transfer = rawEdge.kind === "controls" ? null : into?.transfer;
              const carrier =
                transfer === "packed" ||
                (transfer !== "unpacked" && rawEdge.targetElementCarrier === true);
              const calleeSlice = await getFlowSlice(
                cand.path,
                {
                  ...(into && into.param.index === undefined
                    ? { line: into.param.line, column: into.param.column }
                    : {
                        line: targetLine,
                        column: 0,
                        paramIndex: into?.param.index ?? NO_PARAMETER,
                      }),
                  ...(memberName ? { memberName } : {}),
                  ...(carrier ? { elementCarrier: true } : {}),
                },
                false,
              );

              const targetParamLine = calleeSlice?.focus.line ?? targetLine;
              const targetParamCol = calleeSlice?.focus.column ?? 0;
              const targetSymbol = calleeSlice?.focus.symbolName ?? cand.name;
              const targetBindingName = calleeSlice?.focus.bindingName ?? cand.name;
              const resolvedParamIndex = calleeSlice?.focus.paramIndex;
              const resolvedMemberName = calleeSlice?.focus.memberName;
              const resolvedElementCarrier = calleeSlice?.focus.elementCarrier ?? carrier;
              const targetEnclosingStartLine =
                calleeSlice?.focus.scopeStartLine ??
                calleeSlice?.focus.enclosingSymbol?.startLine ??
                cand.line;
              const confidence: RabbitHoleConfidence =
                cand.match === "name" || into?.hit.isSure === false ? "heuristic" : "exact";
              const destinationKey = makeScopeKey(
                targetBlob ?? req.commit,
                cand.path,
                targetBindingName,
                resolvedMemberName,
                targetEnclosingStartLine,
                resolvedElementCarrier,
              );

              const argNum = argIndex + 1;
              const transferLabel =
                rawEdge.kind === "controls"
                  ? `controls → ${targetSymbol} · from ${rootSlice.focus.symbolName}`
                  : rawEdge.qualifier === "in template" || rawEdge.qualifier === "in expression"
                    ? `arg ${argNum} → ${targetSymbol} · contains ${rootSlice.focus.symbolName}`
                    : rawEdge.keywordName
                      ? `${rawEdge.keywordName}= → ${targetSymbol}`
                      : `arg ${argNum} → ${targetSymbol}`;

              const callFrame: RabbitHoleReturnContext | undefined = rawEdge.callReturnTo
                ? {
                    path: req.path,
                    line: rawEdge.callReturnTo.line,
                    column: rawEdge.callReturnTo.column,
                    calleeName: rawEdge.callReturnTo.calleeName,
                    ...(rawEdge.calleeLine !== undefined && rawEdge.calleeColumn !== undefined
                      ? { callLine: rawEdge.calleeLine, callColumn: rawEdge.calleeColumn }
                      : {}),
                    ...(rawEdge.callReturnTo.outerSymbol
                      ? { outerSymbol: rawEdge.callReturnTo.outerSymbol }
                      : {}),
                  }
                : undefined;
              const nextStack: RabbitHoleReturnContext[] | undefined = callFrame
                ? (activeStack[0] &&
                  activeStack[0].path === callFrame.path &&
                  activeStack[0].line === callFrame.line &&
                  activeStack[0].column === callFrame.column &&
                  activeStack[0].calleeName === callFrame.calleeName &&
                  activeStack[0].callLine === callFrame.callLine &&
                  activeStack[0].callColumn === callFrame.callColumn &&
                  activeStack[0].outerSymbol === callFrame.outerSymbol
                    ? activeStack
                    : [callFrame, ...activeStack]
                  ).slice(0, MAX_RETURN_STACK)
                : undefined;

              const cursor: RabbitHoleTarget = {
                path: cand.path,
                line: targetParamLine,
                column: targetParamCol,
                ...(resolvedParamIndex !== undefined ? { paramIndex: resolvedParamIndex } : {}),
                ...(resolvedMemberName ? { memberName: resolvedMemberName } : {}),
                ...(resolvedElementCarrier ? { elementCarrier: true } : {}),
                transferLabel,
                ...(callFrame ? { returnTo: callFrame } : {}),
                ...(nextStack && nextStack.length > 0 ? { returnStack: nextStack } : {}),
              };

              const calleeDisp = rawEdge.calleeName ?? cand.name;
              const label =
                rawEdge.kind === "controls"
                  ? `controls → ${calleeDisp} · ${targetSymbol}`
                  : `→ ${calleeDisp} · ${targetSymbol}`;

              return {
                kind: rawEdge.kind,
                direction: "down",
                label,
                destinationKey,
                targetPath: cand.path,
                targetLine: targetParamLine,
                targetSymbol,
                ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
                confidence,
                cursor,
              };
            };
            return Promise.all((taking.length > 0 ? taking : [undefined]).map(edgeInto));
          }),
        );
        for (const edge of downEdges.flat()) {
          pushEdge(edge);
        }
        return { edges: out, truncations };
      }

      // `rawEdge.direction === "up"` (RHS call return into def/write)
      const upEdgesPerCand = await Promise.all(
        callableCandidates.map(async (cand): Promise<Omit<RabbitHoleEdge, "id">[]> => {
          const [targetBlob, returns] = await Promise.all([
            getBlobOid(cand.path),
            getReturnsInFile(cand.path, cand.line),
          ]);
          const confidence: RabbitHoleConfidence = cand.match === "name" ? "heuristic" : "exact";

          if (returns.length === 0) {
            const fnSlice = await getFlowSlice(cand.path, { line: cand.line, column: 0 }, false);
            const resolvedCol =
              fnSlice?.appearances[fnSlice.initialAppearanceIndex]?.col ??
              fnSlice?.focus.column ??
              0;
            const destinationKey = makeScopeKey(
              targetBlob ?? req.commit,
              cand.path,
              fnSlice?.focus.bindingName ?? cand.name,
              fnSlice?.focus.memberName,
              fnSlice?.focus.scopeStartLine ??
                fnSlice?.focus.enclosingSymbol?.startLine ??
                cand.line,
            );
            return [
              {
                kind: "return",
                direction: "up",
                label: `← ${cand.name}()`,
                destinationKey,
                targetPath: cand.path,
                targetLine: cand.line,
                targetSymbol: cand.name,
                confidence,
                cursor: {
                  path: cand.path,
                  line: cand.line,
                  column: resolvedCol,
                  ...(rawEdge.transferLabel ? { transferLabel: rawEdge.transferLabel } : {}),
                },
              },
            ];
          }

          // `x, y = f()`: `y` comes only from what `f` returns second.
          const taken = rawEdge.resultPart;
          const reaching = taken
            ? returns
                .flatMap((ret) => ret.parts ?? [ret])
                .filter((ret) => partsMeet(ret.part, taken))
            : returns;
          // A constant (`nil`, `0`) says little next to a value that can be traced on.
          const traceable = reaching.filter((ret) => ret.identName !== undefined);
          return Promise.all(
            (taken && traceable.length > 0 ? traceable : reaching).map(
              async (ret): Promise<Omit<RabbitHoleEdge, "id">> => {
                const retLine = ret.identLine ?? ret.line;
                const retCol = ret.identColumn ?? ret.column;
                const retSym = ret.identName ?? cand.name;
                const retSlice = ret.identName
                  ? await getFlowSlice(cand.path, { line: retLine, column: retCol }, false)
                  : null;
                const destinationKey = makeScopeKey(
                  targetBlob ?? req.commit,
                  cand.path,
                  retSlice?.focus.bindingName ?? retSym,
                  retSlice?.focus.memberName,
                  retSlice?.focus.scopeStartLine ??
                    retSlice?.focus.enclosingSymbol?.startLine ??
                    cand.line,
                );
                return {
                  kind: "return",
                  direction: "up",
                  label: `← ${retSym} from ${cand.name}()`,
                  destinationKey,
                  targetPath: cand.path,
                  targetLine: retLine,
                  targetSymbol: retSym,
                  confidence,
                  cursor: {
                    path: cand.path,
                    line: retLine,
                    column: retCol,
                    ...(rawEdge.transferLabel ? { transferLabel: rawEdge.transferLabel } : {}),
                  },
                };
              },
            ),
          );
        }),
      );
      for (const edge of upEdgesPerCand.flat()) {
        pushEdge(edge);
      }
      return { edges: out, truncations };
    }

    // 2. Return out (`return x`, `controls return`)
    if (rawEdge.targetKind === "return_out") {
      const capturesOf = (site: VerifiedCallSite): VerifiedCallSiteCapture[] =>
        site.captures.filter((cap) => partsMeet(rawEdge.resultPart, cap.part));
      // `const [x] = f()` takes the item itself out of the list `f` returns.
      const carrierInto = (cap: VerifiedCallSiteCapture | undefined): boolean | undefined => {
        const transfer = partTransfer(rawEdge.resultPart, cap?.part);
        if (transfer === null) return rawEdge.targetElementCarrier;
        return transfer === "same" ? rawEdge.resultPartIsCarrier : transfer === "packed";
      };
      if (activeStack.length > 0) {
        const top = activeStack[0]!;
        const rest = activeStack.slice(1);
        // The frame holds the first name the call was assigned to; the part picks which it is.
        // One assignment can call the function twice, so it's the call itself that counts.
        const site = rawEdge.resultPart
          ? (await getCallSitesInFile(top.path, top.calleeName)).find(
              (s) =>
                s.callLine === top.callLine &&
                s.callColumn === top.callColumn &&
                s.captures.length > 0,
            )
          : undefined;
        const backTo: { line: number; column: number; capture?: VerifiedCallSiteCapture }[] = site
          ? capturesOf(site).map((c) => ({ line: c.line, column: c.column, capture: c }))
          : [{ line: top.line, column: top.column }];
        const targetBlob = await getBlobOid(top.path);
        for (const { line, column, capture } of backTo) {
          const carrier = carrierInto(capture);
          const targetSlice = await getFlowSlice(
            top.path,
            { line, column, ...(carrier ? { elementCarrier: true } : {}) },
            false,
          );
          const resolvedCarrier = targetSlice?.focus.elementCarrier ?? carrier;
          const fallbackName = capture?.name ?? top.outerSymbol ?? top.calleeName;
          const destinationKey = makeScopeKey(
            targetBlob ?? req.commit,
            top.path,
            targetSlice?.focus.bindingName ?? fallbackName,
            targetSlice?.focus.memberName,
            targetSlice?.focus.scopeStartLine ?? targetSlice?.focus.enclosingSymbol?.startLine ?? 0,
            resolvedCarrier,
          );
          pushEdge({
            kind: rawEdge.kind,
            direction: "down",
            label: `↩ back to ${shortFileName(top.path)}:${line}`,
            destinationKey,
            targetPath: top.path,
            targetLine: line,
            targetSymbol: targetSlice?.focus.symbolName ?? fallbackName,
            ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
            confidence: "exact",
            cursor: {
              path: top.path,
              line,
              column,
              ...(resolvedCarrier ? { elementCarrier: true } : {}),
              transferLabel: `↩ returned from ${top.calleeName}()`,
              ...(rest[0] ? { returnTo: rest[0] } : {}),
              ...(rest.length > 0 ? { returnStack: rest } : {}),
            },
          });
        }
        return { edges: out, truncations };
      }

      if (rawEdge.returnOrigin) {
        const retOrigin = rawEdge.returnOrigin;
        const callSitesResult = await runCrossFileCallSites(retOrigin.fnName, retOrigin.className);
        if (callSitesResult.grepFailed) {
          complete = false;
        }
        if (callSitesResult.capped) {
          complete = false;
          recordCallsiteTruncation(callSitesResult);
        }
        const edgesPerFile = await Promise.all(
          callSitesResult.files.map(async ({ path: callerPath, sites }) => {
            const [callerOutline, callerBlob] = await Promise.all([
              getOutline(callerPath, "foreground"),
              getBlobOid(callerPath),
            ]);

            const edgesPerSite = await Promise.all(
              sites.map(async (site): Promise<Omit<RabbitHoleEdge, "id">[]> => {
                const confidence = await reachOf(callerPath, callerOutline, site, retOrigin);
                if (!confidence) return [];
                if (site.captures.length > 0) {
                  return Promise.all(
                    capturesOf(site).map(async (cap): Promise<Omit<RabbitHoleEdge, "id">> => {
                      const reachesAsCarrier = carrierInto(cap);
                      const capSlice = await getFlowSlice(
                        callerPath,
                        {
                          line: cap.line,
                          column: cap.column,
                          ...(cap.memberName ? { memberName: cap.memberName } : {}),
                          ...(reachesAsCarrier ? { elementCarrier: true } : {}),
                        },
                        false,
                      );
                      const capCarrier = capSlice?.focus.elementCarrier ?? reachesAsCarrier;
                      const destinationKey = makeScopeKey(
                        callerBlob ?? req.commit,
                        callerPath,
                        capSlice?.focus.bindingName ?? cap.name,
                        capSlice?.focus.memberName ?? cap.memberName,
                        capSlice?.focus.scopeStartLine ??
                          capSlice?.focus.enclosingSymbol?.startLine ??
                          site.enclosingSymbol?.startLine,
                        capCarrier,
                      );
                      return {
                        kind: rawEdge.kind,
                        direction: "down",
                        label: `↩ ${cap.name} (${shortFileName(callerPath)}:${cap.line})`,
                        destinationKey,
                        targetPath: callerPath,
                        targetLine: cap.line,
                        targetSymbol: capCarrier ? `${cap.name}[]` : cap.name,
                        ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
                        confidence,
                        cursor: {
                          path: callerPath,
                          line: cap.line,
                          column: cap.column,
                          ...(cap.memberName ? { memberName: cap.memberName } : {}),
                          ...(capCarrier ? { elementCarrier: true } : {}),
                          transferLabel: `↩ returned from ${retOrigin.fnName}()`,
                        },
                      };
                    }),
                  );
                }
                if (site.directReturn) {
                  const dr = site.directReturn;
                  const destinationKey = makeScopeKey(
                    callerBlob ?? req.commit,
                    callerPath,
                    retOrigin.fnName,
                    undefined,
                    site.enclosingSymbol?.startLine,
                  );
                  return [
                    {
                      kind: rawEdge.kind,
                      direction: "down",
                      label: `↩ ${shortFileName(callerPath)}:${dr.line}`,
                      destinationKey,
                      targetPath: callerPath,
                      targetLine: dr.line,
                      targetSymbol: retOrigin.fnName,
                      ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
                      confidence,
                      cursor: {
                        path: callerPath,
                        line: dr.line,
                        column: dr.column,
                      },
                    },
                  ];
                }
                if (site.directOuterCall) {
                  const outer = site.directOuterCall;
                  const destinationKey = makeScopeKey(
                    callerBlob ?? req.commit,
                    callerPath,
                    outer.calleeName,
                    undefined,
                    site.enclosingSymbol?.startLine,
                  );
                  return [
                    {
                      kind: rawEdge.kind,
                      direction: "down",
                      label: `↩ into ${outer.calleeName}() (${shortFileName(callerPath)}:${site.callLine})`,
                      destinationKey,
                      targetPath: callerPath,
                      targetLine: site.callLine,
                      targetSymbol: `${outer.calleeName}()`,
                      ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
                      confidence,
                      cursor: {
                        path: callerPath,
                        line: outer.calleeLine,
                        column: outer.calleeColumn,
                        transferLabel: `↩ returned from ${retOrigin.fnName}()`,
                      },
                    },
                  ];
                }
                return [];
              }),
            );
            return edgesPerSite.flat();
          }),
        );
        for (const edge of edgesPerFile.flat()) {
          pushEdge(edge);
        }
      }
      return { edges: out, truncations };
    }

    // 3. Intra-file local / field target
    if (
      (rawEdge.targetKind === "local" || rawEdge.targetKind === "field") &&
      rawEdge.targetLine !== undefined &&
      rawEdge.targetColumn !== undefined
    ) {
      const targetBindingName = rawEdge.targetBindingName ?? rawEdge.targetSymbol ?? "";
      const targetSymbol = rawEdge.targetSymbol ?? targetBindingName;
      const targetCarrier = rawEdge.targetElementCarrier === true ? true : undefined;
      const destinationKey = makeScopeKey(
        rootBlob ?? req.commit,
        req.path,
        targetBindingName,
        rawEdge.targetMemberName,
        rawEdge.targetEnclosingStartLine,
        targetCarrier,
      );
      pushEdge({
        kind: rawEdge.kind,
        direction: rawEdge.direction,
        label: rawEdge.label,
        destinationKey,
        targetPath: req.path,
        targetLine: rawEdge.targetLine,
        targetSymbol,
        ...(rawEdge.qualifier ? { qualifier: rawEdge.qualifier } : {}),
        confidence: rawEdge.confidence,
        cursor: {
          path: req.path,
          line: rawEdge.targetLine,
          column: rawEdge.targetColumn,
          ...(rawEdge.targetMemberName ? { memberName: rawEdge.targetMemberName } : {}),
          ...(targetCarrier ? { elementCarrier: true } : {}),
          ...(rawEdge.transferLabel ? { transferLabel: rawEdge.transferLabel } : {}),
          ...(activeStack[0] ? { returnTo: activeStack[0] } : {}),
          ...(activeStack.length > 0 ? { returnStack: activeStack } : {}),
        },
      });
      return { edges: out, truncations };
    }

    // 4. Parameter callers (`up` from a function parameter `def`)
    if (rawEdge.targetKind === "param_callers" && rawEdge.paramOrigin) {
      const origin = rawEdge.paramOrigin;
      const isCtor = isConstructorOrigin(origin.fnName, origin.className);
      const callSitesResult = await runCrossFileCallSites(origin.fnName, origin.className);
      if (callSitesResult.grepFailed) {
        complete = false;
      }
      if (callSitesResult.capped) {
        complete = false;
        recordCallsiteTruncation(callSitesResult);
      }
      const edgesPerFile = await Promise.all(
        callSitesResult.files.map(async ({ path: callerPath, sites }) => {
          const [callerOutline, callerBlob] = await Promise.all([
            getOutline(callerPath, "foreground"),
            getBlobOid(callerPath),
          ]);

          const reaches = await Promise.all(
            sites.map((site) => reachOf(callerPath, callerOutline, site, origin)),
          );
          const matchedSites = sites.flatMap((site, i) => {
            const reach = reaches[i];
            if (!reach) return [];
            // `Box::plus(b, n)` passes the receiver first; the parameters start after it.
            const explicitReceiver =
              origin.takesReceiver && isCalleeType(site.calleeTypeName, origin.className);
            const argParts = site.args.map((arg) => arg.part);
            return argumentsTaken(
              argParts,
              explicitReceiver ? afterReceiver(origin.takes) : origin.takes,
            ).flatMap(({ arg, taken, isSure }) => {
              const matchedArg = site.args[arg]!;
              // An item of a rest parameter is an argument, or an item of a spread one.
              const transfer = partTransfer(matchedArg.part, taken);
              const carrier =
                transfer === "unpacked" ||
                (req.elementCarrier === true &&
                  !(transfer === "packed" && "index" in matchedArg.part && !matchedArg.part.isRun));

              // `**named` passes to a parameter `b` what it holds under that name.
              const memberName =
                "exceptKeys" in matchedArg.part && !isOneOfAny(matchedArg.part) && "key" in taken
                  ? taken.key
                  : origin.memberName;
              const propHit = memberName
                ? (matchedArg.objectProps?.find((p) => p.key === memberName) ??
                  matchedArg.objectProps?.find((p) => p.key === "*"))
                : undefined;
              if (memberName && matchedArg.objectProps && !propHit) {
                return [];
              }
              const confidence: RabbitHoleConfidence = isSure ? reach : "heuristic";
              return [{ site, matchedArg, memberName, propHit, carrier, confidence }];
            });
          });

          return Promise.all(
            matchedSites.map(
              async ({
                site,
                matchedArg,
                memberName,
                propHit,
                carrier,
                confidence,
              }): Promise<Omit<RabbitHoleEdge, "id">> => {
                const isSpreadPropHit = propHit?.key === "*";
                const argLine = propHit
                  ? (propHit.identLine ?? propHit.line)
                  : (matchedArg.identLine ?? matchedArg.line);
                const argCol = propHit
                  ? (propHit.identColumn ?? propHit.column)
                  : (matchedArg.identColumn ?? matchedArg.column);
                // The name still to follow in what is passed.
                const nextArgMember =
                  (propHit ? isSpreadPropHit && propHit.identName : matchedArg.identName) &&
                  memberName
                    ? memberName
                    : undefined;
                const passed = propHit ?? matchedArg;
                const passedName = passed.identName ?? passed.expression;
                const argName = nextArgMember ? `${passedName}.${nextArgMember}` : passedName;

                const rawBindingName = propHit
                  ? (propHit.identName ?? propHit.key)
                  : (matchedArg.identName ?? argName);

                const callerSlice = await getFlowSlice(
                  callerPath,
                  {
                    line: argLine,
                    column: argCol,
                    ...(nextArgMember ? { memberName: nextArgMember } : {}),
                    ...(carrier ? { elementCarrier: true } : {}),
                  },
                  false,
                );
                const callerCarrier = callerSlice?.focus.elementCarrier ?? carrier;
                const destinationKey = makeScopeKey(
                  callerBlob ?? req.commit,
                  callerPath,
                  callerSlice?.focus.bindingName ?? rawBindingName,
                  callerSlice?.focus.memberName ?? nextArgMember,
                  callerSlice?.focus.scopeStartLine ??
                    callerSlice?.focus.enclosingSymbol?.startLine ??
                    site.enclosingSymbol?.startLine,
                  callerCarrier,
                );

                const callerCtx = site.enclosingSymbol?.name
                  ? `${site.enclosingSymbol.name}()`
                  : shortFileName(callerPath);

                return {
                  kind: "caller",
                  direction: "up",
                  label: `← ${callerCtx}:${argLine}`,
                  destinationKey,
                  targetPath: callerPath,
                  targetLine: argLine,
                  targetSymbol: callerCarrier ? `${argName}[]` : argName,
                  ...(isSpreadPropHit && memberName ? { qualifier: `carries .${memberName}` } : {}),
                  confidence,
                  cursor: {
                    path: callerPath,
                    line: argLine,
                    column: argCol,
                    ...(nextArgMember ? { memberName: nextArgMember } : {}),
                    ...(callerCarrier ? { elementCarrier: true } : {}),
                    transferLabel: `passed to ${isCtor ? origin.className : origin.fnName}()`,
                  },
                };
              },
            ),
          );
        }),
      );
      for (const edge of edgesPerFile.flat()) {
        pushEdge(edge);
      }
      return { edges: out, truncations };
    }

    // 5. Import origin (`up` from an imported binding `def`)
    if (rawEdge.targetKind === "import_def" && rawEdge.importOrigin) {
      const importOrigin = rawEdge.importOrigin;
      const defPayload = await findDefsMemo(req.path, importOrigin.line, importOrigin.column);
      if (defPayload.transient) crossTransient = true;
      if (!defPayload.complete) complete = false;

      if (defPayload.candidates.length > effectiveMaxCandidates || !defPayload.complete) {
        complete = false;
        recordCandidateTruncation(defPayload.candidates.length, defPayload.complete);
      }

      const importEdges = await Promise.all(
        defPayload.candidates
          .slice(0, effectiveMaxCandidates)
          .map(async (cand): Promise<Omit<RabbitHoleEdge, "id">> => {
            const [targetBlob, importedSlice] = await Promise.all([
              getBlobOid(cand.path),
              getFlowSlice(cand.path, { line: cand.line, column: 0 }, false),
            ]);
            const resolvedCol =
              importedSlice?.appearances[importedSlice.initialAppearanceIndex]?.col ??
              importedSlice?.focus.column ??
              0;
            const destinationKey = makeScopeKey(
              targetBlob ?? req.commit,
              cand.path,
              importedSlice?.focus.bindingName ?? cand.name,
              importedSlice?.focus.memberName,
              importedSlice?.focus.scopeStartLine ??
                importedSlice?.focus.enclosingSymbol?.startLine ??
                cand.line,
            );
            return {
              kind: "alias",
              direction: "up",
              label: `← ${cand.name} (${shortFileName(cand.path)}:${cand.line})`,
              destinationKey,
              targetPath: cand.path,
              targetLine: cand.line,
              targetSymbol: cand.name,
              confidence: cand.match === "name" ? "heuristic" : "exact",
              cursor: {
                path: cand.path,
                line: cand.line,
                column: resolvedCol,
                transferLabel: `imported as ${importOrigin.localName}`,
              },
            };
          }),
      );
      for (const edge of importEdges) {
        pushEdge(edge);
      }
      return { edges: out, truncations };
    }

    return { edges: out, truncations };
  };

  const parsedRuns = rootDiffFile ? parseDiffFileRuns(rootDiffFile) : null;

  const skipEdgeResolution = Boolean(sharedCtx?.skipEdgesForBelow);
  const effectiveDirFilter =
    sharedCtx?.belowDirectionFilter ?? (req.onlyDirection ? req.direction : undefined);
  let hasRawEdgesForBelow = false;
  const checkRawDir = effectiveDirFilter ?? req.direction;
  const appearances: RabbitHoleAppearance[] = await Promise.all(
    rootSlice.appearances.map(async (app: FlowAppearance): Promise<RabbitHoleAppearance> => {
      const appKey = `${scopeKey}#${app.line}:${app.col}`;
      const diff = computeAppearanceDiff(
        rootDiffFile,
        parsedRuns,
        app.line,
        app.statementRange,
        isLeft,
      );

      const resolvedEdges: RabbitHoleEdge[] = [];
      const appTruncationMap = new Map<string, RabbitHoleTruncationCap>();
      if (!skipEdgeResolution) {
        const seenAppearanceEdges = new Set<string>();
        const edgeCounter = { value: 0 };
        const filteredRawEdges = app.edges.filter(
          (rawEdge) =>
            !effectiveDirFilter ||
            rawEdge.targetKind === "local" ||
            rawEdge.targetKind === "field" ||
            rawEdge.direction === effectiveDirFilter,
        );
        const expandedList = await Promise.all(
          filteredRawEdges.map((rawEdge) => resolveRawEdge(rawEdge)),
        );
        for (const expanded of expandedList) {
          for (const edge of expanded.edges) {
            const dedupeKey = `${edge.direction}:${edge.kind}:${edge.destinationKey}:${edge.targetPath}:${edge.targetLine}:${edge.cursor.line}:${edge.cursor.column}`;
            if (seenAppearanceEdges.has(dedupeKey)) continue;
            seenAppearanceEdges.add(dedupeKey);
            const id = `${appKey}::${edge.direction}:${edge.kind}:${edgeCounter.value++}`;
            resolvedEdges.push({ id, ...edge });
          }
          for (const cap of expanded.truncations) {
            mergeTruncationCap(appTruncationMap, cap);
          }
        }
      } else if (sharedCtx?.belowHasRawEdgesPayloads && !hasRawEdgesForBelow) {
        for (const rawEdge of app.edges) {
          if (rawEdge.direction !== checkRawDir) continue;
          if (
            (rawEdge.targetKind === "local" || rawEdge.targetKind === "field") &&
            rawEdge.targetLine !== undefined &&
            rawEdge.targetColumn !== undefined
          ) {
            const targetBindingName = rawEdge.targetBindingName ?? rawEdge.targetSymbol ?? "";
            const targetCarrier = rawEdge.targetElementCarrier === true ? true : undefined;
            const destKey = makeScopeKey(
              rootBlob ?? req.commit,
              req.path,
              targetBindingName,
              rawEdge.targetMemberName,
              rawEdge.targetEnclosingStartLine,
              targetCarrier,
            );
            if (destKey === scopeKey) continue;
          }
          hasRawEdgesForBelow = true;
          break;
        }
      }
      const appTruncations = [...appTruncationMap.values()];

      return {
        key: appKey,
        line: app.line,
        col: app.col,
        endCol: app.endCol,
        ...(app.ordinalOnLine !== undefined ? { ordinalOnLine: app.ordinalOnLine } : {}),
        role: app.role,
        excerpt: app.excerpt,
        ...(app.excerptSpan ? { excerptSpan: app.excerptSpan } : {}),
        statementRange: app.statementRange,
        ...(app.inlineOrigin ? { inlineOrigin: app.inlineOrigin } : {}),
        ...(app.inMethod ? { inMethod: app.inMethod } : {}),
        diff,
        edges: resolvedEdges,
        ...(appTruncations.length > 0 ? { truncations: appTruncations } : {}),
      };
    }),
  );

  // Server-computed bounded multi-hop PR change lookahead (`edge.below`)
  const includeBelow = req.includeBelow ?? true;
  if (includeBelow) {
    const orderedRootEdges: RabbitHoleEdge[] = [];
    const seenRootEdgeKeys = new Set<string>();
    const dirsToScan: readonly RabbitHoleDirection[] = req.onlyDirection
      ? [req.direction]
      : (["down", "up"] as const);
    for (const dir of dirsToScan) {
      for (const app of appearances) {
        for (const edge of app.edges) {
          if (edge.direction !== dir) continue;
          if (edge.destinationKey === scopeKey) continue;
          const key = `${edge.direction}\0${edge.destinationKey}`;
          if (seenRootEdgeKeys.has(key)) continue;
          seenRootEdgeKeys.add(key);
          orderedRootEdges.push(edge);
        }
      }
    }

    if (orderedRootEdges.length > 0) {
      const belowMap = new Map<string, RabbitHoleEdgeBelowSummary>();
      const nodeMemo = new Map<string, Promise<RabbitHolePayload | null>>();
      const evaluatedDestKeys = new Set<string>();
      const belowHasRawEdgesPayloads = new WeakSet<RabbitHolePayload>();

      const fetchBelowNode = (
        cursor: RabbitHoleTarget,
        destKey: string,
        dir: RabbitHoleDirection,
        needEdges: boolean,
      ): { budgeted: boolean; promise: Promise<RabbitHolePayload | null> } => {
        const memoKey = `${dir}\0${destKey}\0${needEdges ? "E" : "L"}`;
        const cached =
          nodeMemo.get(memoKey) ?? (needEdges ? undefined : nodeMemo.get(`${dir}\0${destKey}\0E`));
        if (cached) {
          return { budgeted: true, promise: cached };
        }
        if (!evaluatedDestKeys.has(destKey)) {
          if (evaluatedDestKeys.size >= maxBelowScopes) {
            return { budgeted: false, promise: Promise.resolve(null) };
          }
          evaluatedDestKeys.add(destKey);
        }
        const p = traceRabbitHoleInternal(
          {
            commit: req.commit,
            path: cursor.path,
            line: cursor.line,
            column: cursor.column,
            direction: dir,
            ...(cursor.paramIndex !== undefined ? { paramIndex: cursor.paramIndex } : {}),
            ...(cursor.memberName !== undefined ? { memberName: cursor.memberName } : {}),
            ...(cursor.elementCarrier ? { elementCarrier: true } : {}),
            ...(cursor.returnTo ? { returnTo: cursor.returnTo } : {}),
            ...(cursor.returnStack ? { returnStack: cursor.returnStack } : {}),
            isLeft,
            includeBelow: false,
            ...(req.signal ? { signal: req.signal } : {}),
          },
          deps,
          {
            ...ctxForChildren,
            skipEdgesForBelow: !needEdges,
            ...(needEdges ? { belowDirectionFilter: dir } : { belowHasRawEdgesPayloads }),
          },
        ).catch((err: unknown) => {
          if (err instanceof OutlineUnavailableError) {
            crossTransient = true;
          }
          return null;
        });
        nodeMemo.set(memoKey, p);
        return { budgeted: true, promise: p };
      };

      interface BelowEdgeState {
        readonly rootEdge: RabbitHoleEdge;
        readonly dir: RabbitHoleDirection;
        readonly visitedInSubgraph: Set<string>;
        readonly changedAppearanceKeys: Set<string>;
        nearestChangedDepth: number | undefined;
        hitBudgetCap: boolean;
        hitDepthHorizon: boolean;
        allVisitedComplete: boolean;
        frontier: { cursor: RabbitHoleTarget; destKey: string }[];
      }

      const edgeStates: BelowEdgeState[] = orderedRootEdges.map((rootEdge) => ({
        rootEdge,
        dir: rootEdge.direction,
        visitedInSubgraph: new Set<string>([scopeKey, rootEdge.destinationKey]),
        changedAppearanceKeys: new Set<string>(),
        nearestChangedDepth: undefined,
        hitBudgetCap: false,
        hitDepthHorizon: false,
        allVisitedComplete: true,
        frontier: [{ cursor: rootEdge.cursor, destKey: rootEdge.destinationKey }],
      }));

      for (let depth = 1; depth <= maxBelowDepth; depth++) {
        const needEdges = depth < maxBelowDepth;
        const batchTasks: { state: BelowEdgeState; promise: Promise<RabbitHolePayload | null> }[] =
          [];
        for (const state of edgeStates) {
          if (state.frontier.length === 0) continue;
          for (const item of state.frontier) {
            const fetched = fetchBelowNode(item.cursor, item.destKey, state.dir, needEdges);
            if (!fetched.budgeted) {
              state.hitBudgetCap = true;
              continue;
            }
            batchTasks.push({ state, promise: fetched.promise });
          }
          state.frontier = [];
        }
        if (batchTasks.length === 0) break;

        const payloads = await Promise.all(batchTasks.map((t) => t.promise));
        for (let i = 0; i < batchTasks.length; i++) {
          const { state } = batchTasks[i]!;
          const payload = payloads[i] ?? null;
          if (!payload) {
            state.allVisitedComplete = false;
            continue;
          }
          if (!payload.complete) {
            state.allVisitedComplete = false;
          }
          let sawChangedHere = false;
          for (const a of payload.appearances) {
            if (
              a.diff.state === "added" ||
              a.diff.state === "modified" ||
              a.diff.state === "deleted"
            ) {
              state.changedAppearanceKeys.add(a.key);
              sawChangedHere = true;
            }
          }
          if (sawChangedHere && state.nearestChangedDepth === undefined) {
            state.nearestChangedDepth = depth;
          }
          if (needEdges) {
            for (const a of payload.appearances) {
              for (const nextEdge of a.edges) {
                if (nextEdge.direction !== state.dir) continue;
                if (state.visitedInSubgraph.has(nextEdge.destinationKey)) continue;
                state.visitedInSubgraph.add(nextEdge.destinationKey);
                state.frontier.push({
                  cursor: nextEdge.cursor,
                  destKey: nextEdge.destinationKey,
                });
              }
            }
          } else if (
            belowHasRawEdgesPayloads.has(payload) ||
            payload.appearances.some((a) =>
              a.edges.some(
                (e) => e.direction === state.dir && !state.visitedInSubgraph.has(e.destinationKey),
              ),
            )
          ) {
            state.hitDepthHorizon = true;
          }
        }
      }

      for (const state of edgeStates) {
        const changedCount = state.changedAppearanceKeys.size;
        const completeBelow =
          !state.hitBudgetCap && !state.hitDepthHorizon && state.allVisitedComplete;
        const truncatedReason = completeBelow
          ? undefined
          : state.hitBudgetCap
            ? "budget"
            : state.hitDepthHorizon
              ? "depth"
              : "incomplete_scope";
        belowMap.set(`${state.dir}\0${state.rootEdge.destinationKey}`, {
          changedCount,
          ...(changedCount > 0 && state.nearestChangedDepth !== undefined
            ? { nearestChangedDepth: state.nearestChangedDepth }
            : {}),
          scannedDepth: maxBelowDepth,
          ...(truncatedReason ? { truncatedReason } : {}),
          complete: completeBelow,
        });
      }

      for (const app of appearances) {
        for (const edge of app.edges) {
          const summary = belowMap.get(`${edge.direction}\0${edge.destinationKey}`);
          if (summary) {
            edge.below = summary;
          }
        }
      }
    }
  }

  const scopeTruncationMap = new Map<string, RabbitHoleTruncationCap>();
  for (const app of appearances) {
    if (!app.truncations) continue;
    for (const cap of app.truncations) {
      mergeTruncationCap(scopeTruncationMap, cap);
    }
  }
  const scopeTruncations = [...scopeTruncationMap.values()];

  const enclosingChanged = computeEnclosingChanged(
    rootDiffFile,
    rootOutline,
    rootSlice.focus.enclosingSymbol,
    appearances,
    isLeft,
  );

  const result: RabbitHolePayload = {
    scopeKey,
    path: req.path,
    side,
    blob: rootBlob,
    language,
    binding: {
      name: rootSlice.focus.bindingName,
      ...(rootSlice.focus.memberName ? { member: rootSlice.focus.memberName } : {}),
      ...(rootSlice.focus.elementCarrier ? { elementCarrier: true } : {}),
      displayName: rootSlice.focus.symbolName,
      kind: rootSlice.focus.kind,
    },
    ...(req.transferLabel ? { transferLabel: req.transferLabel } : {}),
    ...(rootSlice.focus.enclosingSymbol
      ? { enclosingSymbol: rootSlice.focus.enclosingSymbol }
      : {}),
    enclosingChanged,
    fileInDiff: Boolean(rootDiffFile),
    appearances,
    initialAppearanceIndex: rootSlice.initialAppearanceIndex,
    ...(scopeTruncations.length > 0 ? { truncations: scopeTruncations } : {}),
    complete: complete && !crossTransient,
    ...(crossTransient ? { transient: true } : {}),
  };
  if (skipEdgeResolution && hasRawEdgesForBelow && sharedCtx?.belowHasRawEdgesPayloads) {
    sharedCtx.belowHasRawEdgesPayloads.add(result);
  }
  return result;
};

export const traceRabbitHole = (
  req: RabbitHoleRequest,
  deps: RabbitHoleDeps,
): Promise<RabbitHolePayload> => traceRabbitHoleInternal(req, deps);
