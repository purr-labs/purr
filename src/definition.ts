// Definition lookup: resolves the identifier and member chain under the cursor
// at (commit, path, line, column) via the tree-sitter scope engine (`resolve`),
// then applies the definition lookup stages:
// 1. `local` (chain length 1) -> proven `match: "scope"` (`variable` | `parameter`)
// 2. `module` -> proven `match: "scope"` or `match: "member"` via `proveModuleBinding`
// 3. `receiver` -> proven `match: "member"` on the exact AST enclosing class or its
//    single static `inherits` base chain (resolved through `proveModuleBinding`)
// 4. `import` -> proven `match: "import"` or `match: "member"` by running
//    `proveModuleExport` (`proveModuleBinding`) on each target file
// 5. `initializerIdent` on a module-scope class field -> continues through
//    `proveModuleBinding` (module and import bindings)
// 6. Fallback -> name-based candidates (`bareName`), labelled `match: "name"`.

import { setImmediate, setTimeout } from "node:timers/promises";

import type {
  DefinitionCandidate,
  DefinitionMatchKind,
  DefinitionPayload,
  DefinitionsPayload,
  DiffFile,
  SymbolKind,
} from "@purr/api-types";
import { escapeRegexLiteral, identifierAt } from "@purr/symbols";

import { MAX_HIGHLIGHT_LINE } from "./highlight/policy.ts";
import { OutlineUnavailableError, type HighlightPriority } from "./highlightService.ts";
import type { ServerBlobOutline, ServerOutlineSymbol } from "./symbols/extract.ts";
import type {
  ProvenModuleBinding,
  ScopePositionNamespace,
  ScopeRange,
  ScopeReference,
  ScopeResolveQuery,
  ScopeResolveResult,
} from "./symbols/scopes.ts";

/** Maximum number of grep-matched files whose outlines are inspected per lookup. */
export const MAX_DEFINITION_FILES = 40;
/** Maximum number of definition candidates returned in one payload. */
export const MAX_DEFINITION_CANDIDATES = 20;

export interface DefinitionLookupDeps {
  /** Reads the UTF-8 text of `path` at `commit`, or `null` when absent or binary. */
  fileText: (commit: string, path: string) => Promise<string | null>;
  /**
   * Which of `paths` are files at `commit`, asked of git together. Without it,
   * or when it fails, each is read, in order, until one is there.
   * Wired to `createHighlightSides(...).present`.
   */
  filesExist?: (commit: string, paths: readonly string[]) => Promise<readonly boolean[]>;
  /**
   * Resolves the symbol outline for `path` at `commit`.
   * Rejects with `OutlineUnavailableError` when the outline service cannot
   * answer right now (transient failure); a deterministic absence is `null`.
   * Wired to `createHighlightSides(...).outline` in `server.ts`.
   */
  outlineFor: (
    commit: string,
    path: string,
    priority?: HighlightPriority,
  ) => Promise<ServerBlobOutline | null>;
  /**
   * `outlineFor` for many files, read together; one that is unavailable
   * rejects alone. Without it each file is asked for by itself.
   * Wired to `createHighlightSides(...).outlineEach`.
   */
  outlinesFor?: (
    commit: string,
    paths: readonly string[],
    priority: HighlightPriority,
  ) => Promise<PromiseSettledResult<ServerBlobOutline | null>[]>;
  /**
   * Runs the tree-sitter scope resolver on `path` at `commit`.
   * Wired to `createHighlightSides(...).resolve` in `server.ts`.
   */
  resolveFor: (
    commit: string,
    path: string,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
    beforeLargeParse?: () => Promise<void>,
  ) => Promise<ScopeResolveResult | null>;
  /** Whole-tree word prefilter (`git grep -l -w <name>` at `commit`). */
  grepFiles?: (commit: string, name: string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** Diff files in the current review scope, for candidate ranking and `prStatus`. */
  scopeDiffFiles?: () => Promise<readonly DiffFile[]>;
}

export interface DefinitionRequest {
  commit: string;
  path: string;
  /** 1-based line number in `path` at `commit`. */
  line: number;
  /** 0-based UTF-16 index into `line`. */
  column: number;
  /** True when `commit` is the left/base side of the scope's diff. */
  isLeft?: boolean;
  signal?: AbortSignal;
}

const TS_JS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const JS_EXTENSION_RE = /\.(?:m|c)?jsx?$/;
const KNOWN_EXT_RE = /\.(?:d\.ts|[mc]?tsx?|[mc]?jsx?)$/;

const dirnameOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
};

/**
 * Joins `baseDir` and a relative module `specifier` (`./...` or `../...`) into
 * a normalized repo-relative path, or `null` if it escapes the repository root.
 */
export const normalizeRelativeImportPath = (baseDir: string, specifier: string): string | null => {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const parts = baseDir ? baseDir.split("/") : [];
  for (const seg of specifier.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join("/") : null;
};

/**
 * Expands a normalized relative module path into the ordered candidate repo
 * paths it can resolve to (`./y` -> `y.ts|tsx|js|...|y/index.*`; `./y.js` ->
 * `y.ts|tsx|...|y.js`; `./y.ts` -> `y.ts`).
 */
export const expandRelativeModuleCandidates = (normalizedPath: string): string[] => {
  const candidates: string[] = [];
  const add = (p: string): void => {
    if (!candidates.includes(p)) candidates.push(p);
  };

  if (KNOWN_EXT_RE.test(normalizedPath)) {
    if (JS_EXTENSION_RE.test(normalizedPath)) {
      const stem = normalizedPath.replace(JS_EXTENSION_RE, "");
      for (const ext of TS_JS_EXTENSIONS) {
        add(`${stem}${ext}`);
      }
    }
    add(normalizedPath);
    return candidates;
  }

  for (const ext of TS_JS_EXTENSIONS) {
    add(`${normalizedPath}${ext}`);
  }
  for (const ext of TS_JS_EXTENSIONS) {
    add(`${normalizedPath}/index${ext}`);
  }
  add(normalizedPath);
  return candidates;
};

/**
 * Resolves a Python import `source` from `fromPath` into candidate module stems:
 * - Leading-dot relative imports resolve relative to `dirnameOf(fromPath)`,
 *   refusing to escape the repo root (`null`).
 * - Absolute imports resolve against the repo root and `src/` only, never
 *   relative to the importing file's directory.
 */
export const resolvePythonImportStems = (fromPath: string, source: string): string[] | null => {
  if (!source) return null;
  if (source.startsWith(".")) {
    let dots = 0;
    while (dots < source.length && source[dots] === ".") {
      dots++;
    }
    const rest = source.slice(dots);
    const baseDir = dirnameOf(fromPath);
    const baseParts = baseDir ? baseDir.split("/") : [];
    const upLevels = dots - 1;
    if (upLevels > baseParts.length) {
      return null;
    }
    const pkgParts = baseParts.slice(0, baseParts.length - upLevels);
    const restParts = rest ? rest.split(".").filter(Boolean) : [];
    return [[...pkgParts, ...restParts].join("/")];
  }

  const relParts = source.split(".").filter(Boolean);
  if (relParts.length === 0) return null;
  const rel = relParts.join("/");
  return [rel, `src/${rel}`];
};

const expandPythonStemToFileCandidates = (stem: string): string[] =>
  stem === "" ? ["__init__.py"] : [`${stem}.py`, `${stem}/__init__.py`];

export interface ResolvedImportTarget {
  /** Candidate repo-relative file paths for this import specifier. */
  paths: string[];
  /** Exported symbol name requested from the target module (`"default"`, `"*"`, or an identifier). */
  importedName: string;
}

type ProvenExportResolution =
  | {
      readonly kind: "symbol";
      readonly path: string;
      readonly outline: ServerBlobOutline;
      readonly symbols: ServerOutlineSymbol[];
      readonly binding: ProvenModuleBinding;
    }
  | {
      readonly kind: "namespace";
      readonly path: string;
      readonly outline: ServerBlobOutline;
    };

const MAX_REEXPORT_HOPS = 3;
const MAX_INHERITS_HOPS = 8;

interface LanguageModuleResolverContext {
  readonly checkFileExists: (filePath: string) => Promise<boolean>;
  /** The first of `filePaths` that is a file purr can show. */
  readonly firstExisting: (filePaths: readonly string[]) => Promise<string | null>;
  readonly getCrossOutline: (filePath: string) => Promise<ServerBlobOutline | null>;
  readonly runResolveOnFile: (
    filePath: string,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
  ) => Promise<ScopeResolveResult | null>;
}

interface ProvenImportSpecifier {
  readonly imported: string;
  readonly source: string;
  readonly typeOnly: boolean;
  readonly submoduleChain?: readonly string[];
}

/**
 * Per-language import, export, and class-member resolution policy (TS/JS vs Python).
 */
interface LanguageModuleResolver {
  readonly enforcesStaticClassMembers: boolean;
  readonly hasConstructorParamProperties: boolean;
  readonly classMemberRequiresValuePosition: boolean;
  readonly resolveOutlineImports: (
    outline: ServerBlobOutline | null,
    fromPath: string,
    symbolName: string,
  ) => { direct: ResolvedImportTarget[]; starExports: string[] };
  readonly resolveImportTarget: (
    ctx: LanguageModuleResolverContext,
    fromPath: string,
    imp: ProvenImportSpecifier,
    subChain: readonly string[],
    queryPosition: ScopePositionNamespace,
  ) => Promise<{
    readonly target: ProvenExportResolution | null;
    readonly effectiveSubChain: readonly string[];
  }>;
  readonly resolveExportInModule: (
    ctx: LanguageModuleResolverContext,
    modulePath: string,
    exportedName: string,
    queryPosition: ScopePositionNamespace,
    hopDepth?: number,
    visited?: Set<string>,
  ) => Promise<{ readonly results: ProvenExportResolution[]; readonly inspectable: boolean }>;
}

const isConstructorMethod = (
  sym: ServerOutlineSymbol,
  parentClass?: ServerOutlineSymbol,
): boolean =>
  sym.kind === "method" &&
  (sym.name === "constructor" ||
    sym.name === "__init__" ||
    (parentClass !== undefined && sym.name === parentClass.name));

/**
 * Bare-name matching compares `sym.bareName ?? sym.name` so Go receiver methods
 * (`(*Server) Run`) and C++ out-of-line methods (`Foo::bar`) match `Run` and `bar`.
 */
const matchesSymbolName = (sym: ServerOutlineSymbol, queryName: string): boolean =>
  (sym.bareName ?? sym.name) === queryName || sym.name === queryName;

const isQualifiedContainerKind = (kind: SymbolKind): boolean =>
  kind === "enum" ||
  kind === "constant" ||
  kind === "namespace" ||
  kind === "module" ||
  kind === "class" ||
  kind === "interface";

const isDataContainerSymbol = (sym: ServerOutlineSymbol): boolean => {
  if (sym.hasSpread) return false;
  if (sym.kind === "constant" || sym.kind === "field") {
    return sym.immutableObject === true;
  }
  return (
    sym.kind === "enum" ||
    sym.kind === "namespace" ||
    sym.kind === "module" ||
    sym.kind === "interface"
  );
};

const isFunctionLocalScopeKind = (kind: SymbolKind): boolean =>
  kind === "function" || kind === "method" || kind === "test";

const isTypeCapableSymbolKind = (kind: SymbolKind): boolean =>
  kind === "interface" ||
  kind === "type" ||
  kind === "class" ||
  kind === "enum" ||
  kind === "enumMember" ||
  kind === "namespace" ||
  kind === "module";

const isValueCapableSymbolKind = (kind: SymbolKind): boolean =>
  kind !== "interface" && kind !== "type";

const isSymbolCompatibleWithPosition = (
  sym: ServerOutlineSymbol,
  position: ScopePositionNamespace,
): boolean =>
  position === "type" ? isTypeCapableSymbolKind(sym.kind) : isValueCapableSymbolKind(sym.kind);

/**
 * Matches a proven module-level binding (`proveModuleBinding`) to its
 * corresponding module-scope `ServerOutlineSymbol`(s), filtering by name,
 * declaration line, `moduleScope !== false`, and value/type namespace position.
 */
const matchProvenBindingSymbolsInOutline = (
  outline: ServerBlobOutline,
  binding: {
    readonly name: string;
    readonly ranges: readonly ScopeRange[];
    readonly outerStartLines?: readonly number[];
  },
  position: ScopePositionNamespace,
): ServerOutlineSymbol[] => {
  const lineSet = new Set<number>();
  for (const r of binding.ranges) {
    lineSet.add(r.startLine);
  }
  for (const ln of binding.outerStartLines ?? []) {
    lineSet.add(ln);
  }

  return outline.symbols.filter(
    (sym) =>
      sym.moduleScope !== false &&
      matchesSymbolName(sym, binding.name) &&
      lineSet.has(sym.startLine) &&
      isSymbolCompatibleWithPosition(sym, position),
  );
};

const locateExistingTsJsModule = async (
  ctx: LanguageModuleResolverContext,
  baseDir: string,
  specifier: string,
): Promise<string | null> => {
  const norm = normalizeRelativeImportPath(baseDir, specifier);
  return norm ? ctx.firstExisting(expandRelativeModuleCandidates(norm)) : null;
};

const TS_JS_MODULE_RESOLVER: LanguageModuleResolver = {
  enforcesStaticClassMembers: true,
  hasConstructorParamProperties: true,
  classMemberRequiresValuePosition: true,

  resolveOutlineImports: (outline, fromPath, symbolName) => {
    const baseDir = dirnameOf(fromPath);
    const direct: ResolvedImportTarget[] = [];
    const starExports: string[] = [];

    for (const imp of outline?.imports ?? []) {
      if (imp.local !== symbolName) continue;
      const norm = normalizeRelativeImportPath(baseDir, imp.source);
      if (!norm) continue;
      direct.push({
        paths: expandRelativeModuleCandidates(norm),
        importedName: imp.imported,
      });
    }

    for (const exp of outline?.exports ?? []) {
      if (!exp.source) continue;
      const norm = normalizeRelativeImportPath(baseDir, exp.source);
      if (!norm) continue;
      const candidates = expandRelativeModuleCandidates(norm);
      if (exp.exported === "*") {
        for (const p of candidates) {
          if (!starExports.includes(p)) starExports.push(p);
        }
      } else if (exp.exported === symbolName) {
        direct.push({
          paths: candidates,
          importedName: exp.local ?? exp.exported,
        });
      }
    }

    return { direct, starExports };
  },

  resolveExportInModule: async (
    ctx,
    modulePath,
    exportedName,
    queryPosition,
    hopDepth = 0,
    visited = new Set<string>(),
  ) => {
    const visitKey = `${modulePath}:${exportedName}:${queryPosition}`;
    if (visited.has(visitKey) || hopDepth > MAX_REEXPORT_HOPS) {
      return { results: [], inspectable: false };
    }
    visited.add(visitKey);

    const outline = await ctx.getCrossOutline(modulePath);
    if (!outline) {
      return { results: [], inspectable: false };
    }

    if (exportedName === "*") {
      const checkRes = await ctx.runResolveOnFile(modulePath, 1, 0, {
        exportedName: "__namespace__",
        position: queryPosition,
      });
      if (!checkRes?.exportResolution || checkRes.exportResolution.status === "uninspectable") {
        return { results: [], inspectable: false };
      }
      return { results: [{ kind: "namespace", path: modulePath, outline }], inspectable: true };
    }

    const res = await ctx.runResolveOnFile(modulePath, 1, 0, {
      exportedName,
      position: queryPosition,
    });
    const expRes = res?.exportResolution;
    if (!expRes || expRes.status === "uninspectable") {
      return { results: [], inspectable: false };
    }
    if (expRes.status === "not_found") {
      return { results: [], inspectable: true };
    }

    const baseDir = dirnameOf(modulePath);

    if (expRes.status === "proven_symbol") {
      const matchedSyms = matchProvenBindingSymbolsInOutline(
        outline,
        expRes.binding,
        queryPosition,
      );
      if (matchedSyms.length === 0) {
        return { results: [], inspectable: true };
      }
      return {
        results: [
          {
            kind: "symbol",
            path: modulePath,
            outline,
            symbols: matchedSyms,
            binding: expRes.binding,
          },
        ],
        inspectable: true,
      };
    }

    if (expRes.status === "proven_namespace_reexport") {
      if (hopDepth >= MAX_REEXPORT_HOPS) {
        return { results: [], inspectable: false };
      }
      const nextPath = await locateExistingTsJsModule(ctx, baseDir, expRes.source);
      if (!nextPath) {
        return { results: [], inspectable: false };
      }
      const nextPos: ScopePositionNamespace = expRes.typeOnly ? "type" : queryPosition;
      return TS_JS_MODULE_RESOLVER.resolveExportInModule(
        ctx,
        nextPath,
        "*",
        nextPos,
        hopDepth + 1,
        visited,
      );
    }

    if (expRes.status === "proven_reexport") {
      if (hopDepth >= MAX_REEXPORT_HOPS) {
        return { results: [], inspectable: false };
      }
      const nextPath = await locateExistingTsJsModule(ctx, baseDir, expRes.source);
      if (!nextPath) {
        return { results: [], inspectable: false };
      }
      const nextPos: ScopePositionNamespace = expRes.typeOnly ? "type" : queryPosition;
      return TS_JS_MODULE_RESOLVER.resolveExportInModule(
        ctx,
        nextPath,
        expRes.imported,
        nextPos,
        hopDepth + 1,
        visited,
      );
    }

    if (hopDepth >= MAX_REEXPORT_HOPS) {
      return { results: [], inspectable: false };
    }

    let allStarInspectable = true;
    let matchingStarSources = 0;
    const starResults: ProvenExportResolution[] = [];

    for (const star of expRes.starSources) {
      const nextPath = await locateExistingTsJsModule(ctx, baseDir, star.source);
      if (!nextPath) {
        allStarInspectable = false;
        break;
      }
      const nextPos: ScopePositionNamespace = star.typeOnly ? "type" : queryPosition;
      const sub = await TS_JS_MODULE_RESOLVER.resolveExportInModule(
        ctx,
        nextPath,
        exportedName,
        nextPos,
        hopDepth + 1,
        visited,
      );
      if (!sub.inspectable) {
        allStarInspectable = false;
        break;
      }
      if (sub.results.length > 0) {
        matchingStarSources++;
        starResults.push(...sub.results);
      }
    }

    if (!allStarInspectable) {
      return { results: [], inspectable: false };
    }
    return {
      results: matchingStarSources === 1 ? starResults : [],
      inspectable: true,
    };
  },

  resolveImportTarget: async (ctx, fromPath, imp, subChain, queryPosition) => {
    const targetPath = await locateExistingTsJsModule(ctx, dirnameOf(fromPath), imp.source);
    if (!targetPath) return { target: null, effectiveSubChain: subChain };
    const effectivePos: ScopePositionNamespace = imp.typeOnly ? "type" : queryPosition;
    const tsRes = await TS_JS_MODULE_RESOLVER.resolveExportInModule(
      ctx,
      targetPath,
      imp.imported,
      effectivePos,
    );
    if (!tsRes.inspectable || tsRes.results.length !== 1) {
      return { target: null, effectiveSubChain: subChain };
    }
    return { target: tsRes.results[0]!, effectiveSubChain: subChain };
  },
};

const resolvePythonFromImport = async (
  ctx: LanguageModuleResolverContext,
  fromPath: string,
  source: string,
  importedName: string,
  hopDepth = 0,
  visited = new Set<string>(),
): Promise<{ readonly results: ProvenExportResolution[]; readonly inspectable: boolean }> => {
  const stems = resolvePythonImportStems(fromPath, source);
  if (!stems) return { results: [], inspectable: false };

  const matches: ProvenExportResolution[] = [];
  for (const stem of stems) {
    if (stem !== "") {
      const modFile = `${stem}.py`;
      if (await ctx.checkFileExists(modFile)) {
        const sub = await PYTHON_MODULE_RESOLVER.resolveExportInModule(
          ctx,
          modFile,
          importedName,
          "value",
          hopDepth,
          visited,
        );
        if (!sub.inspectable) return { results: [], inspectable: false };
        matches.push(...sub.results);
      }
    }

    const initFile = stem === "" ? "__init__.py" : `${stem}/__init__.py`;
    if (await ctx.checkFileExists(initFile)) {
      const sub = await PYTHON_MODULE_RESOLVER.resolveExportInModule(
        ctx,
        initFile,
        importedName,
        "value",
        hopDepth,
        visited,
      );
      if (!sub.inspectable) return { results: [], inspectable: false };
      matches.push(...sub.results);
    }

    const subStem = stem === "" ? importedName : `${stem}/${importedName}`;
    for (const subCandidate of [`${subStem}.py`, `${subStem}/__init__.py`]) {
      if (await ctx.checkFileExists(subCandidate)) {
        const subOutline = await ctx.getCrossOutline(subCandidate);
        const checkRes = await ctx.runResolveOnFile(subCandidate, 1, 0, {
          exportedName: "__submodule__",
          position: "value",
        });
        if (
          !subOutline ||
          !checkRes?.exportResolution ||
          checkRes.exportResolution.status === "uninspectable"
        ) {
          return { results: [], inspectable: false };
        }
        matches.push({ kind: "namespace", path: subCandidate, outline: subOutline });
      }
    }
  }

  return {
    results: matches.length === 1 ? matches : [],
    inspectable: true,
  };
};

const PYTHON_MODULE_RESOLVER: LanguageModuleResolver = {
  enforcesStaticClassMembers: false,
  hasConstructorParamProperties: false,
  classMemberRequiresValuePosition: false,

  resolveOutlineImports: (outline, fromPath, symbolName) => {
    const direct: ResolvedImportTarget[] = [];
    for (const imp of outline?.imports ?? []) {
      if (imp.local !== symbolName) continue;
      const effectiveSource =
        imp.submoduleChain && imp.submoduleChain.length > 0
          ? [imp.source, ...imp.submoduleChain].join(".")
          : imp.source;
      const stems = resolvePythonImportStems(fromPath, effectiveSource);
      if (!stems) continue;
      const paths: string[] = [];
      for (const stem of stems) {
        for (const p of expandPythonStemToFileCandidates(stem)) {
          if (!paths.includes(p)) paths.push(p);
        }
        if (imp.imported !== "*") {
          const subStem = stem === "" ? imp.imported : `${stem}/${imp.imported}`;
          for (const p of expandPythonStemToFileCandidates(subStem)) {
            if (!paths.includes(p)) paths.push(p);
          }
        }
      }
      direct.push({ paths, importedName: imp.imported });
    }
    return { direct, starExports: [] };
  },

  resolveExportInModule: async (
    ctx,
    modulePath,
    exportedName,
    _queryPosition,
    hopDepth = 0,
    visited = new Set<string>(),
  ) => {
    const visitKey = `py:${modulePath}:${exportedName}`;
    if (visited.has(visitKey) || hopDepth > MAX_REEXPORT_HOPS) {
      return { results: [], inspectable: false };
    }
    visited.add(visitKey);

    const outline = await ctx.getCrossOutline(modulePath);
    if (!outline) {
      return { results: [], inspectable: false };
    }

    const res = await ctx.runResolveOnFile(modulePath, 1, 0, {
      exportedName,
      position: "value",
    });
    const expRes = res?.exportResolution;
    if (!expRes || expRes.status === "uninspectable") {
      return { results: [], inspectable: false };
    }
    if (expRes.status === "not_found") {
      return { results: [], inspectable: true };
    }

    if (expRes.status === "proven_symbol") {
      const syms = matchProvenBindingSymbolsInOutline(outline, expRes.binding, "value");
      if (syms.length !== 1) {
        return { results: [], inspectable: true };
      }
      return {
        results: [
          {
            kind: "symbol",
            path: modulePath,
            outline,
            symbols: syms,
            binding: expRes.binding,
          },
        ],
        inspectable: true,
      };
    }

    if (expRes.status === "proven_reexport") {
      if (hopDepth >= MAX_REEXPORT_HOPS) {
        return { results: [], inspectable: false };
      }
      return resolvePythonFromImport(
        ctx,
        modulePath,
        expRes.source,
        expRes.imported,
        hopDepth + 1,
        visited,
      );
    }

    return { results: [], inspectable: true };
  },

  resolveImportTarget: async (ctx, fromPath, imp, subChain) => {
    let effectiveSubChain = subChain;
    if (imp.imported === "*") {
      if (imp.submoduleChain && imp.submoduleChain.length > 0) {
        if (subChain.length < imp.submoduleChain.length) {
          return { target: null, effectiveSubChain };
        }
        for (let i = 0; i < imp.submoduleChain.length; i++) {
          if (subChain[i] !== imp.submoduleChain[i]) {
            return { target: null, effectiveSubChain };
          }
        }
        effectiveSubChain = subChain.slice(imp.submoduleChain.length);
      }
      const fullSource =
        imp.submoduleChain && imp.submoduleChain.length > 0
          ? [imp.source, ...imp.submoduleChain].join(".")
          : imp.source;
      const stems = resolvePythonImportStems(fromPath, fullSource);
      if (!stems) return { target: null, effectiveSubChain };
      const existingFiles: string[] = [];
      for (const stem of stems) {
        for (const cand of expandPythonStemToFileCandidates(stem)) {
          if (await ctx.checkFileExists(cand)) {
            existingFiles.push(cand);
          }
        }
      }
      if (existingFiles.length !== 1) return { target: null, effectiveSubChain };
      const modPath = existingFiles[0]!;
      const modOutline = await ctx.getCrossOutline(modPath);
      const checkRes = await ctx.runResolveOnFile(modPath, 1, 0, {
        exportedName: "__submodule__",
        position: "value",
      });
      if (
        !modOutline ||
        !checkRes?.exportResolution ||
        checkRes.exportResolution.status === "uninspectable"
      ) {
        return { target: null, effectiveSubChain };
      }
      return {
        target: { kind: "namespace", path: modPath, outline: modOutline },
        effectiveSubChain,
      };
    }

    const pyRes = await resolvePythonFromImport(ctx, fromPath, imp.source, imp.imported);
    if (!pyRes.inspectable || pyRes.results.length !== 1) {
      return { target: null, effectiveSubChain };
    }
    return { target: pyRes.results[0]!, effectiveSubChain };
  },
};

const MODULE_RESOLVERS_BY_LANGUAGE: Readonly<Record<string, LanguageModuleResolver>> = {
  python: PYTHON_MODULE_RESOLVER,
};

const moduleResolverFor = (
  language: string | undefined,
  fromPath?: string,
): LanguageModuleResolver => {
  if (language && Object.hasOwn(MODULE_RESOLVERS_BY_LANGUAGE, language)) {
    return MODULE_RESOLVERS_BY_LANGUAGE[language]!;
  }
  if (!language && fromPath?.endsWith(".py")) {
    return PYTHON_MODULE_RESOLVER;
  }
  return TS_JS_MODULE_RESOLVER;
};

/**
 * Extracts relative TS/JS or Python import targets from `outline.imports` and
 * `outline.exports` (in file `fromPath`) that bind `symbolName`, plus any
 * `export *` re-export targets, as hints for candidate file admission and ranking.
 */
export const resolveOutlineImportsForSymbol = (
  outline: ServerBlobOutline | null,
  fromPath: string,
  symbolName: string,
): { direct: ResolvedImportTarget[]; starExports: string[] } =>
  moduleResolverFor(outline?.language, fromPath).resolveOutlineImports(
    outline,
    fromPath,
    symbolName,
  );

/**
 * Computes `prStatus` ("added" | "modified" | "none") for an `OutlineSymbol`
 * relative to its file's `DiffFile` in the current review scope.
 */
export const symbolPrStatus = (
  diffFile: DiffFile | undefined,
  sym: ServerOutlineSymbol,
  isLeft = false,
): "added" | "modified" | "none" => {
  if (!diffFile) return "none";
  if (isLeft) {
    if (diffFile.status === "removed") return "modified";
    for (const hunk of diffFile.hunks) {
      let oldCursor = hunk.oldStart;
      for (const line of hunk.lines) {
        if (line.type === "del") {
          const ln = line.oldNumber ?? oldCursor;
          if (ln >= sym.startLine && ln <= sym.endLine) return "modified";
          oldCursor = ln + 1;
        } else if (line.type === "add") {
          if (oldCursor > sym.startLine && oldCursor <= sym.endLine) return "modified";
        } else if (line.type === "context") {
          oldCursor = (line.oldNumber ?? oldCursor) + 1;
        }
      }
    }
    return "none";
  }

  if (diffFile.status === "added") return "added";

  const addedLines = new Set<number>();
  const delTextsForAddedLine = new Map<number, string[]>();
  let touchedByDeletion = false;

  for (const hunk of diffFile.hunks) {
    let newCursor = hunk.newStart;
    let currentDelTexts: string[] = [];
    let currentAddLines: number[] = [];

    const flushRun = (): void => {
      if (currentDelTexts.length > 0 && currentAddLines.length > 0) {
        for (const ln of currentAddLines) {
          delTextsForAddedLine.set(ln, currentDelTexts);
        }
      }
      currentDelTexts = [];
      currentAddLines = [];
    };

    for (const line of hunk.lines) {
      if (line.type === "del") {
        currentDelTexts.push(line.text);
        if (newCursor >= sym.startLine && newCursor <= sym.endLine) {
          touchedByDeletion = true;
        }
      } else if (line.type === "add") {
        const ln = line.newNumber ?? newCursor;
        addedLines.add(ln);
        currentAddLines.push(ln);
        newCursor = ln + 1;
      } else if (line.type === "context") {
        flushRun();
        newCursor = (line.newNumber ?? newCursor) + 1;
      }
    }
    flushRun();
  }

  let allAdded = sym.endLine >= sym.startLine;
  let anyAdded = false;
  for (let l = sym.startLine; l <= sym.endLine; l++) {
    if (addedLines.has(l)) {
      anyAdded = true;
    } else {
      allAdded = false;
    }
  }

  if (allAdded) {
    const bare = sym.bareName ?? sym.name;
    const wordRe = new RegExp(`\\b${escapeRegexLiteral(bare)}\\b`);
    for (let l = sym.startLine; l <= sym.endLine; l++) {
      const delTexts = delTextsForAddedLine.get(l);
      if (delTexts?.some((text) => wordRe.test(text))) {
        return "modified";
      }
    }
    return "added";
  }

  if (anyAdded || touchedByDeletion) {
    return "modified";
  }

  return "none";
};

interface SameFileHit {
  sym: ServerOutlineSymbol;
  inEnclosingScope: boolean;
  enclosingDepth: number;
  selfEncloses: boolean;
  bareMemberPenalty: number;
}

/**
 * Collects symbols named `name` from the current file's outline, ordered with
 * the innermost enclosing scope around `cursorLine` first.
 */
export const sameFileCandidatesFromOutline = (
  outline: ServerBlobOutline | null,
  cursorLine: number,
  name: string,
  path: string,
  diffFile: DiffFile | undefined,
  isLeft = false,
): DefinitionCandidate[] => {
  if (!outline || outline.symbols.length === 0) return [];
  const hits: SameFileHit[] = [];

  const walk = (
    symbols: readonly ServerOutlineSymbol[],
    ancestors: readonly ServerOutlineSymbol[],
  ): void => {
    for (const sym of symbols) {
      if (matchesSymbolName(sym, name)) {
        const parent = ancestors[ancestors.length - 1];
        const grandParent = ancestors[ancestors.length - 2];
        const isCtorParamField =
          (sym.kind === "field" || sym.kind === "property") &&
          parent !== undefined &&
          isConstructorMethod(parent, grandParent);
        const effectiveAncestors = isCtorParamField ? ancestors.slice(0, -1) : ancestors;

        let outOfScopeLocal = false;
        let enclosingDepth = 0;
        let inEnclosingScope = true;
        for (const anc of effectiveAncestors) {
          const containsCursor = anc.startLine <= cursorLine && cursorLine <= anc.endLine;
          if (isFunctionLocalScopeKind(anc.kind)) {
            if (
              !containsCursor ||
              (cursorLine <= anc.headerEndLine && sym.startLine > anc.headerEndLine)
            ) {
              outOfScopeLocal = true;
              break;
            }
          }
          if (containsCursor) {
            if (inEnclosingScope) enclosingDepth++;
          } else {
            inEnclosingScope = false;
          }
        }

        if (!outOfScopeLocal) {
          const selfEncloses = sym.startLine <= cursorLine && cursorLine <= sym.endLine;
          const parentContainsCursor =
            parent !== undefined && parent.startLine <= cursorLine && cursorLine <= parent.endLine;
          const bareMemberPenalty =
            !selfEncloses &&
            (sym.kind === "field" ||
              (sym.kind === "enumMember" && !(parent?.kind === "enum" && parentContainsCursor)))
              ? 1
              : 0;
          hits.push({
            sym,
            inEnclosingScope,
            enclosingDepth,
            selfEncloses,
            bareMemberPenalty,
          });
        }
      }
      if (sym.children.length > 0) {
        walk(sym.children, [...ancestors, sym]);
      }
    }
  };

  walk(outline.symbols, []);

  hits.sort((a, b) => {
    if (a.inEnclosingScope !== b.inEnclosingScope) {
      return a.inEnclosingScope ? -1 : 1;
    }
    if (a.bareMemberPenalty !== b.bareMemberPenalty) {
      return a.bareMemberPenalty - b.bareMemberPenalty;
    }
    if (a.enclosingDepth !== b.enclosingDepth) {
      return b.enclosingDepth - a.enclosingDepth;
    }
    if (a.selfEncloses !== b.selfEncloses) {
      return a.selfEncloses ? -1 : 1;
    }
    return a.sym.startLine - b.sym.startLine;
  });

  return hits.map(({ sym, inEnclosingScope }) => ({
    path,
    line: sym.startLine,
    kind: sym.kind,
    name: sym.name,
    prStatus: symbolPrStatus(diffFile, sym, isLeft),
    match: inEnclosingScope ? "scope" : "name",
  }));
};

const extractClassMemberSymbols = (
  classSym: ServerOutlineSymbol,
  memberName: string,
  options: {
    readonly resolver: LanguageModuleResolver;
    readonly isStatic: boolean;
    readonly isPrivate: boolean;
  },
): ServerOutlineSymbol[] => {
  const members: ServerOutlineSymbol[] = [];
  for (const child of classSym.children) {
    if (
      child.kind !== "field" &&
      child.kind !== "property" &&
      child.kind !== "method" &&
      child.kind !== "enumMember"
    ) {
      continue;
    }
    if (options.isPrivate) {
      if (child.name === memberName) {
        members.push(child);
      }
      continue;
    }
    if (options.resolver.enforcesStaticClassMembers) {
      if (options.isStatic && child.static !== true) continue;
      if (!options.isStatic && child.static === true) continue;
    }
    if (
      (memberName === "constructor" ||
        memberName === "__init__" ||
        !isConstructorMethod(child, classSym)) &&
      matchesSymbolName(child, memberName)
    ) {
      members.push(child);
    }
    if (
      options.resolver.hasConstructorParamProperties &&
      !options.isStatic &&
      isConstructorMethod(child, classSym)
    ) {
      for (const paramSym of child.children) {
        if (
          (paramSym.kind === "field" || paramSym.kind === "property") &&
          matchesSymbolName(paramSym, memberName)
        ) {
          members.push(paramSym);
        }
      }
    }
  }
  return members;
};

const walkContainerChildrenChain = (
  startContainer: ServerOutlineSymbol,
  subSegments: readonly string[],
  memberName: string,
  queryPosition?: ScopePositionNamespace,
): ServerOutlineSymbol[] => {
  if (!isDataContainerSymbol(startContainer)) return [];
  let currentContainers: ServerOutlineSymbol[] = [startContainer];
  for (const seg of subSegments) {
    const nextContainers: ServerOutlineSymbol[] = [];
    for (const cont of currentContainers) {
      if (!isDataContainerSymbol(cont)) continue;
      for (const child of cont.children) {
        if (matchesSymbolName(child, seg) && isDataContainerSymbol(child)) {
          nextContainers.push(child);
        }
      }
    }
    currentContainers = nextContainers;
    if (currentContainers.length === 0) return [];
  }

  const matched: ServerOutlineSymbol[] = [];
  for (const container of currentContainers) {
    if (!isDataContainerSymbol(container)) continue;
    for (const child of container.children) {
      if (
        matchesSymbolName(child, memberName) &&
        (memberName === "constructor" ||
          memberName === "__init__" ||
          !isConstructorMethod(child, container)) &&
        (queryPosition === undefined || isSymbolCompatibleWithPosition(child, queryPosition))
      ) {
        matched.push(child);
      }
    }
  }
  return matched;
};

/**
 * Walks a proven member chain `subChain` (`chain.slice(1)`) on module-level
 * symbol(s) `rootSymbols`:
 * - Data containers only: `immutableObject: true` constants (and nested object
 *   fields), `enum`, `namespace`, `module`, `interface`, and `class` (static
 *   members only in JS/TS, in value position).
 * - Never walks into `function`, `method`, `property`, or arrow bodies, or
 *   mutable class fields.
 * - Filters leaf members by `queryPosition` (`value` vs `type`).
 */
const walkProvenSymbolMemberChain = (
  rootSymbols: readonly ServerOutlineSymbol[],
  subChain: readonly string[],
  language: string | undefined,
  queryPosition: ScopePositionNamespace = "value",
): ServerOutlineSymbol[] => {
  if (subChain.length === 0) {
    return rootSymbols.filter((sym) => isSymbolCompatibleWithPosition(sym, queryPosition));
  }
  const resolver = moduleResolverFor(language);
  const matched: ServerOutlineSymbol[] = [];

  for (const rootSym of rootSymbols) {
    if (rootSym.hasSpread) continue;
    if (rootSym.kind === "class") {
      if (resolver.classMemberRequiresValuePosition && queryPosition !== "value") continue;
      const firstMember = subChain[0]!;
      const classMembers = extractClassMemberSymbols(rootSym, firstMember, {
        resolver,
        isStatic: true,
        isPrivate: false,
      });
      if (classMembers.length !== 1) continue;
      const firstSym = classMembers[0]!;
      if (subChain.length === 1) {
        if (isSymbolCompatibleWithPosition(firstSym, queryPosition)) {
          matched.push(firstSym);
        }
      } else {
        const rest = subChain.slice(1, -1);
        const leaf = subChain[subChain.length - 1]!;
        const children = walkContainerChildrenChain(firstSym, rest, leaf, queryPosition);
        if (children.length === 1) {
          matched.push(...children);
        }
      }
      continue;
    }
    if (isDataContainerSymbol(rootSym)) {
      const children = walkContainerChildrenChain(
        rootSym,
        subChain.slice(0, -1),
        subChain[subChain.length - 1]!,
        queryPosition,
      );
      if (children.length === 1) {
        matched.push(...children);
      }
    }
  }

  return matched;
};

/**
 * Resolves `X.Y` (or `Ns.X.Y` / `CONFIG.nested.timeout`) in `outline` for
 * name-based container fallback (`matchKind = "name"`).
 */
export const resolveQualifiedMemberFromOutline = (
  outline: ServerBlobOutline | null,
  chain: readonly string[],
  memberName: string,
  path: string,
  diffFile: DiffFile | undefined,
  isLeft = false,
  cursorLine?: number,
  matchKind: DefinitionMatchKind = "name",
): DefinitionCandidate[] => {
  if (!outline || outline.symbols.length === 0 || chain.length === 0) return [];
  const rootName = chain[0]!;

  interface RootHit {
    sym: ServerOutlineSymbol;
    inEnclosingScope: boolean;
    enclosingDepth: number;
  }
  const rootHits: RootHit[] = [];

  const walkRoots = (
    symbols: readonly ServerOutlineSymbol[],
    ancestors: readonly ServerOutlineSymbol[],
  ): void => {
    for (const sym of symbols) {
      if (
        matchesSymbolName(sym, rootName) &&
        isQualifiedContainerKind(sym.kind) &&
        !sym.hasSpread
      ) {
        let outOfScope = false;
        let inEnclosingScope = true;
        let enclosingDepth = 0;
        for (const anc of ancestors) {
          if (cursorLine !== undefined) {
            const contains = anc.startLine <= cursorLine && cursorLine <= anc.endLine;
            if (isFunctionLocalScopeKind(anc.kind) && !contains) {
              outOfScope = true;
              break;
            }
            if (contains) {
              if (inEnclosingScope) enclosingDepth++;
            } else {
              inEnclosingScope = false;
            }
          } else if (isFunctionLocalScopeKind(anc.kind)) {
            outOfScope = true;
            break;
          }
        }
        if (!outOfScope) {
          rootHits.push({ sym, inEnclosingScope, enclosingDepth });
        }
      }
      if (
        sym.children.length > 0 &&
        (cursorLine !== undefined || !isFunctionLocalScopeKind(sym.kind))
      ) {
        walkRoots(sym.children, [...ancestors, sym]);
      }
    }
  };
  walkRoots(outline.symbols, []);

  if (rootHits.length === 0) return [];
  rootHits.sort((a, b) => {
    if (a.inEnclosingScope !== b.inEnclosingScope) return a.inEnclosingScope ? -1 : 1;
    if (a.enclosingDepth !== b.enclosingDepth) return b.enclosingDepth - a.enclosingDepth;
    return a.sym.startLine - b.sym.startLine;
  });

  const subSegments = chain.slice(1);
  const matchedSymbols: ServerOutlineSymbol[] = [];
  for (const { sym: rootSym } of rootHits) {
    matchedSymbols.push(...walkContainerChildrenChain(rootSym, subSegments, memberName));
  }

  return matchedSymbols.map((sym) => ({
    path,
    line: sym.startLine,
    kind: sym.kind,
    name: sym.name,
    prStatus: symbolPrStatus(diffFile, sym, isLeft),
    match: matchKind,
  }));
};

const collectOutlineMatches = (
  outline: ServerBlobOutline | null,
  names: ReadonlySet<string>,
  path: string,
  diffFile: DiffFile | undefined,
  isLeft = false,
  matchKind: DefinitionMatchKind = "name",
  topLevelOnly = false,
): DefinitionCandidate[] => {
  if (!outline || outline.symbols.length === 0) return [];
  const out: DefinitionCandidate[] = [];
  const walk = (symbols: readonly ServerOutlineSymbol[]): void => {
    for (const sym of symbols) {
      if (names.has(sym.bareName ?? sym.name) || names.has(sym.name)) {
        out.push({
          path,
          line: sym.startLine,
          kind: sym.kind,
          name: sym.name,
          prStatus: symbolPrStatus(diffFile, sym, isLeft),
          match: matchKind,
        });
      }
      if (!topLevelOnly && sym.children.length > 0 && !isFunctionLocalScopeKind(sym.kind)) {
        walk(sym.children);
      }
    }
  };
  walk(outline.symbols);
  return out;
};

const findDiffFileForPath = (
  diffFiles: readonly DiffFile[],
  path: string,
  isLeft = false,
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

const isTestFilePath = (p: string): boolean =>
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^./]+$/i.test(p);

/**
 * Ranks grep-matched files (excluding `currentPath`):
 * 1. Relative-import-resolved files from `currentPath`
 * 2. Star-export files from `currentPath`
 * 3. Files in the current scope's diff
 * 4. Remaining grep-matched files
 *
 * Unless `currentPath` itself is a test file, non-test production files in
 * tiers 2–4 are ranked ahead of test files (while direct imports in tier 1
 * stay at the very top).
 */
export const rankCandidateFiles = ({
  currentPath,
  greppedFiles,
  directImportPaths,
  starExportPaths,
  scopePaths,
}: {
  currentPath: string;
  greppedFiles: readonly string[];
  directImportPaths: readonly string[];
  starExportPaths: readonly string[];
  scopePaths: ReadonlySet<string>;
}): string[] => {
  const greppedSet = new Set<string>();
  const uniqueGrepped: string[] = [];
  for (const file of greppedFiles) {
    if (file === currentPath || greppedSet.has(file)) continue;
    greppedSet.add(file);
    uniqueGrepped.push(file);
  }

  const deprioritizeTests = !isTestFilePath(currentPath);
  const tier0: string[] = [];
  const tier1: string[] = [];
  const tier2: string[] = [];
  const tier3: string[] = [];
  const testTier1: string[] = [];
  const testTier2: string[] = [];
  const testTier3: string[] = [];
  const placed = new Set<string>();

  for (const p of directImportPaths) {
    if (p !== currentPath && greppedSet.has(p) && !placed.has(p)) {
      placed.add(p);
      tier0.push(p);
    }
  }

  for (const p of starExportPaths) {
    if (p !== currentPath && greppedSet.has(p) && !placed.has(p)) {
      placed.add(p);
      if (deprioritizeTests && isTestFilePath(p)) {
        testTier1.push(p);
      } else {
        tier1.push(p);
      }
    }
  }

  for (const p of uniqueGrepped) {
    if (placed.has(p)) continue;
    placed.add(p);
    if (deprioritizeTests && isTestFilePath(p)) {
      if (scopePaths.has(p)) {
        testTier2.push(p);
      } else {
        testTier3.push(p);
      }
    } else if (scopePaths.has(p)) {
      tier2.push(p);
    } else {
      tier3.push(p);
    }
  }

  return [...tier0, ...tier1, ...tier2, ...tier3, ...testTier1, ...testTier2, ...testTier3];
};

const findOutlineSymbolAtLine = (
  outline: ServerBlobOutline | null,
  line: number,
  name: string,
): ServerOutlineSymbol | null => {
  if (!outline) return null;
  let found: ServerOutlineSymbol | null = null;
  const walk = (syms: readonly ServerOutlineSymbol[]): void => {
    for (const sym of syms) {
      if (sym.startLine === line && matchesSymbolName(sym, name)) {
        found = sym;
        return;
      }
      if (sym.children.length > 0) {
        walk(sym.children);
        if (found) return;
      }
    }
  };
  walk(outline.symbols);
  return found;
};

/**
 * Locates the enclosing `class` (or `enum`) symbol in `outline` by exact AST
 * line range and class name from the `resolve` job.
 */
const findEnclosingClassSymbol = (
  outline: ServerBlobOutline | null,
  classRange: ScopeRange,
  className: string | null | undefined,
): ServerOutlineSymbol | null => {
  if (!outline || className === null) return null;
  const candidates: ServerOutlineSymbol[] = [];
  const walk = (syms: readonly ServerOutlineSymbol[]): void => {
    for (const sym of syms) {
      if (
        (sym.kind === "class" || sym.kind === "enum") &&
        sym.startLine === classRange.startLine &&
        sym.endLine === classRange.endLine &&
        (className === undefined || matchesSymbolName(sym, className))
      ) {
        candidates.push(sym);
      }
      if (sym.children.length > 0) {
        walk(sym.children);
      }
    }
  };
  walk(outline.symbols);
  return candidates.length === 1 ? candidates[0]! : null;
};

/** Runs a full definition lookup for `(commit, path, line, column)`. */
export const findDefinitions = async (
  req: DefinitionRequest,
  deps: DefinitionLookupDeps,
): Promise<DefinitionPayload> => {
  const diff = diffReadOnce(deps);
  const proven = await lookUp(req, diff.deps, "foreground");
  const definition = "byName" in proven ? await proven.byName() : proven;
  return diff.failed() ? { ...definition, transient: true } : definition;
};

/**
 * `deps` with a diff that is read once and is empty when git fails, and
 * whether it did: each `prStatus` told from it is then a guess, not to be kept.
 */
const diffReadOnce = (
  deps: DefinitionLookupDeps,
): { deps: DefinitionLookupDeps; failed: () => boolean } => {
  let failed = false;
  let files: Promise<readonly DiffFile[]> | undefined;
  const { scopeDiffFiles } = deps;
  if (!scopeDiffFiles) return { deps, failed: () => false };
  const read = (): Promise<readonly DiffFile[]> =>
    scopeDiffFiles().catch(() => {
      failed = true;
      return [];
    });
  return { deps: { ...deps, scopeDiffFiles: () => (files ??= read()) }, failed: () => failed };
};

/** What a reader calls and constructs, which is what a block of lines is asked for. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: definition kinds
const CALLABLE_KINDS: ReadonlySet<DefinitionCandidate["kind"]> = new Set([
  "function",
  "method",
  "class",
]);

export interface DefinitionsRequest {
  commit: string;
  path: string;
  /** 1-based first and last line. */
  from: number;
  to: number;
  /** How long, in milliseconds, the file had been in front of the reader when they were asked for. */
  shownFor?: number;
  isLeft?: boolean;
  signal?: AbortSignal;
}

/**
 * How long a large file is in front of the reader before it is parsed ahead of
 * a click. That takes some 0.4 s a megabyte and cannot be stopped: begun for a
 * reader who steps on through commits, it would take the machine's time from
 * their next step, for nothing.
 */
const LARGE_FILE_WAIT_MS = 1000;

/** How many names a block of lines searches the repository for: each search reads the whole tree. */
export const MAX_NAMES_SEARCHED = 40;

/**
 * The repository searches of one block: one per name, however many lookups ask,
 * and none past `MAX_NAMES_SEARCHED`. A lookup that needed one that failed or
 * was not made may lack a definition a click would find.
 */
const searchesOfBlock = ({ grepFiles }: DefinitionLookupDeps) => {
  // oxlint-disable-next-line purr/no-adhoc-state -- index: one block's searches by name, dropped with the request
  const found = new Map<string, Promise<readonly string[]>>();
  const mayAsk = (name: string): boolean => found.has(name) || found.size < MAX_NAMES_SEARCHED;
  const search: NonNullable<typeof grepFiles> = async (commit, name, signal) => {
    if (!mayAsk(name)) throw new Error(`no search left for ${name}`);
    const files = found.get(name) ?? grepFiles!(commit, name, signal);
    found.set(name, files);
    return files;
  };
  return {
    mayAsk,
    /** What one lookup searches with, and whether it got every answer it asked for. */
    forLookup: () => {
      let answered = true;
      return {
        deps: grepFiles && {
          grepFiles: ((...asked) =>
            search(...asked).catch((error: unknown) => {
              answered = false;
              throw error;
            })) satisfies typeof grepFiles,
        },
        allAnswered: () => answered,
      };
    },
  };
};

/**
 * `findDefinitions` for the functions used in a block of lines, ahead of any
 * click and in the background: those the file and its imports prove, then the
 * calls that only their name can find, up to `MAX_NAMES_SEARCHED` names. What
 * could not be read right now is left out, for the click to ask again.
 */
export const findDefinitionsInLines = async (
  { from, to, shownFor = 0, ...at }: DefinitionsRequest,
  deps: DefinitionLookupDeps,
): Promise<DefinitionsPayload> => {
  at.signal?.throwIfAborted();
  const untilStayed = (): Promise<void> =>
    setTimeout(
      Math.max(0, LARGE_FILE_WAIT_MS - shownFor),
      undefined,
      at.signal && { signal: at.signal },
    );
  const lines = { referencesIn: { from, to } };
  const block = await deps.resolveFor(at.commit, at.path, from, 0, lines, untilStayed);
  // Uses that resolve alike have one answer where the code proves it: past the
  // resolver, such a lookup reads nothing of the position it is for.
  const alike = Map.groupBy(block?.references ?? [], ({ resolved }) => JSON.stringify(resolved));

  const diff = diffReadOnce(deps);
  const lookUpUse = async (
    { line, column, resolved }: ScopeReference,
    searches?: Pick<DefinitionLookupDeps, "grepFiles">,
  ) => {
    // With all it reads in memory, one lookup would follow another with no turn
    // for the requests a reader waits for.
    await setImmediate();
    at.signal?.throwIfAborted();
    return lookUp({ ...at, line, column }, { ...diff.deps, ...searches }, "background", resolved);
  };
  const answers: DefinitionsPayload["answers"] = [];
  const unproven: ScopeReference[] = [];
  for (const uses of alike.values()) {
    const definition = await lookUpUse(uses[0]!);
    if (diff.failed()) return { answers: [] };
    const calls = uses.filter((use) => use.called);
    if ("byName" in definition) {
      unproven.push(...calls);
      continue;
    }
    if (definition.transient) continue;
    const callable = definition.candidates.some(({ kind }) => CALLABLE_KINDS.has(kind));
    if (!callable && calls.length === 0) continue;
    answers.push({ at: uses.map((use) => [use.line, use.column]), definition });
  }

  // What a name finds in its own file depends on the line it is used on.
  const named = new Map<string, DefinitionsPayload["answers"][number]>();
  const searches = searchesOfBlock(deps);
  for (const use of unproven) {
    if (!searches.mayAsk(use.resolved.identifier)) continue;
    const search = searches.forLookup();
    const found = await lookUpUse(use, search.deps);
    const definition = "byName" in found ? await found.byName() : found;
    if (definition.transient || !search.allAnswered()) continue;
    const key = JSON.stringify(definition);
    const answer = named.get(key) ?? { at: [], definition };
    answer.at.push([use.line, use.column]);
    named.set(key, answer);
  }
  at.signal?.throwIfAborted();
  return { answers: diff.failed() ? [] : [...answers, ...named.values()] };
};

/**
 * The definition the code proves for a position, or `byName` to go on and
 * search for its name. `known` is what the resolver said of the position, when
 * it has been asked already.
 */
const lookUp = async (
  req: DefinitionRequest,
  deps: DefinitionLookupDeps,
  priority: HighlightPriority,
  known?: ScopeResolveResult,
): Promise<DefinitionPayload | { byName: () => Promise<DefinitionPayload> }> => {
  const isLeft = Boolean(req.isLeft);
  if (
    !Number.isInteger(req.line) ||
    req.line < 1 ||
    !Number.isInteger(req.column) ||
    !Number.isFinite(req.column) ||
    req.column < 0
  ) {
    return { name: "", candidates: [], complete: true };
  }

  const sameFileOutline = await deps.outlineFor(req.commit, req.path, priority);

  /** Something this lookup needed could not be read right now: its answer is not to be kept. */
  let crossTransient = false;
  const nothingFound = (): DefinitionPayload => ({
    name: "",
    candidates: [],
    complete: !crossTransient,
    ...(crossTransient ? { transient: true } : {}),
  });
  const fileTextMemo = new Map<string, Promise<string | null>>();
  const getFileText = (filePath: string): Promise<string | null> => {
    const existing = fileTextMemo.get(filePath);
    if (existing) return existing;
    const p = deps.fileText(req.commit, filePath).catch(() => {
      crossTransient = true;
      return null;
    });
    fileTextMemo.set(filePath, p);
    return p;
  };

  const runResolveOnFile = (
    filePath: string,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
  ): Promise<ScopeResolveResult | null> =>
    deps.resolveFor(req.commit, filePath, line, column, query).catch((error: unknown) => {
      if (!(error instanceof OutlineUnavailableError)) throw error;
      crossTransient = true;
      return null;
    });

  let resolved = known ?? (await runResolveOnFile(req.path, req.line, req.column));

  // When `resolved` is `null` (oversized file > MAX_HIGHLIGHT_CHARS,
  // generated file, or grammarless file) OR when the clicked line was blanked by
  // `prepareInput` (`rawLine.length > MAX_HIGHLIGHT_LINE`), fall back to
  // `identifierAt` on the raw line and run name-based matching.
  if (!resolved || !resolved.identifier) {
    const sourceText = await getFileText(req.path);
    if (sourceText === null) {
      return nothingFound();
    }
    const rawLines = sourceText.split(/\r?\n/);
    if (req.line > rawLines.length) {
      return nothingFound();
    }
    const rawLine = rawLines[req.line - 1] ?? "";
    if (resolved === null || rawLine.length > MAX_HIGHLIGHT_LINE) {
      const span = identifierAt(rawLine, req.column);
      if (span) {
        resolved = {
          identifier: span.name,
          chain: [span.name],
          position: "value",
          binding: { kind: "unresolved" },
        };
      }
    }
  }

  if (!resolved || !resolved.identifier) {
    return nothingFound();
  }

  const { identifier: name, chain, position, binding } = resolved;
  const diffFiles = deps.scopeDiffFiles ? await deps.scopeDiffFiles() : ([] as readonly DiffFile[]);
  const sameFileDiff = findDiffFileForPath(diffFiles, req.path, isLeft);

  const outlineByPath = new Map<string, ServerBlobOutline | null>();
  let crossOutlineCount = 0;

  const outlinesOf = (
    paths: readonly string[],
  ): Promise<PromiseSettledResult<ServerBlobOutline | null>[]> =>
    deps.outlinesFor
      ? deps.outlinesFor(req.commit, paths, priority)
      : Promise.allSettled(paths.map((path) => deps.outlineFor(req.commit, path, priority)));

  /**
   * Reads other files' outlines into `outlineByPath`, up to
   * `MAX_DEFINITION_FILES` in all. In the foreground when the reader is
   * waiting: background outlines start only once the pool has been idle.
   */
  const loadCrossOutlines = async (paths: readonly string[]): Promise<void> => {
    const wanted = paths
      .filter((path) => path !== req.path && !outlineByPath.has(path))
      .slice(0, MAX_DEFINITION_FILES - crossOutlineCount);
    if (wanted.length === 0) return;
    crossOutlineCount += wanted.length;
    const settled = await outlinesOf(wanted);
    for (const [i, path] of wanted.entries()) {
      const answer = settled[i]!;
      if (answer.status === "fulfilled") {
        outlineByPath.set(path, answer.value);
      } else if (answer.reason instanceof OutlineUnavailableError) {
        crossTransient = true;
        outlineByPath.set(path, null);
      } else {
        throw answer.reason;
      }
    }
  };

  const getCrossOutline = async (filePath: string): Promise<ServerBlobOutline | null> => {
    if (filePath === req.path) return sameFileOutline;
    await loadCrossOutlines([filePath]);
    return outlineByPath.get(filePath) ?? null;
  };

  /** Whether `filePath` has an outline, asked for outside the lookup's `MAX_DEFINITION_FILES`. */
  const hasOutline = async (filePath: string): Promise<boolean> => {
    const [answer] = await outlinesOf([filePath]);
    return answer?.status === "fulfilled" && answer.value !== null;
  };

  /**
   * The first of `filePaths` the file view can show: one that is binary or too
   * large is passed over. An outline proves a file is neither, and is what is
   * asked for next.
   */
  const firstExisting = async (filePaths: readonly string[]): Promise<string | null> => {
    const present = await deps.filesExist?.(req.commit, filePaths).catch(() => undefined);
    for (const [i, filePath] of filePaths.entries()) {
      if (present && !present[i]) continue;
      if (present && (await hasOutline(filePath))) return filePath;
      if ((await getFileText(filePath)) !== null) return filePath;
    }
    return null;
  };

  const checkFileExists = async (filePath: string): Promise<boolean> =>
    (await firstExisting([filePath])) !== null;

  const resolverCtx: LanguageModuleResolverContext = {
    checkFileExists,
    firstExisting,
    getCrossOutline,
    runResolveOnFile,
  };

  /**
   * Resolves a proven import and continues `subChain` in the target module.
   */
  const resolveProvenImportChain = async (
    fromPath: string,
    fromLang: string | undefined,
    imp: ProvenImportSpecifier,
    subChain: readonly string[],
    queryPosition: ScopePositionNamespace,
  ): Promise<DefinitionCandidate[]> => {
    if (queryPosition === "value" && imp.typeOnly) return [];

    const resolver = moduleResolverFor(fromLang, fromPath);
    const { target, effectiveSubChain } = await resolver.resolveImportTarget(
      resolverCtx,
      fromPath,
      imp,
      subChain,
      queryPosition,
    );
    if (!target) return [];

    if (effectiveSubChain.length === 0) {
      if (target.kind !== "symbol") return [];
      const diffFile = findDiffFileForPath(diffFiles, target.path, isLeft);
      return target.symbols.map((sym) => ({
        path: target.path,
        line: sym.startLine,
        kind: sym.kind,
        name: sym.name,
        prStatus: symbolPrStatus(diffFile, sym, isLeft),
        match: "import",
      }));
    }

    if (target.kind === "namespace") {
      const firstExport = effectiveSubChain[0]!;
      const restChain = effectiveSubChain.slice(1);
      const nsExports = await resolver.resolveExportInModule(
        resolverCtx,
        target.path,
        firstExport,
        queryPosition,
      );
      if (!nsExports.inspectable || nsExports.results.length !== 1) return [];
      const expRes = nsExports.results[0]!;
      if (expRes.kind !== "symbol") return [];
      const diffFile = findDiffFileForPath(diffFiles, expRes.path, isLeft);
      if (restChain.length > 0 && (!expRes.binding.isConst || expRes.binding.isMutatedRoot)) {
        return [];
      }
      const finalSyms =
        restChain.length === 0
          ? expRes.symbols.filter((sym) => isSymbolCompatibleWithPosition(sym, queryPosition))
          : walkProvenSymbolMemberChain(
              expRes.symbols,
              restChain,
              expRes.outline.language,
              queryPosition,
            );
      return finalSyms.map((sym) => ({
        path: expRes.path,
        line: sym.startLine,
        kind: sym.kind,
        name: sym.name,
        prStatus: symbolPrStatus(diffFile, sym, isLeft),
        match: "member",
      }));
    }

    if (!target.binding.isConst || target.binding.isMutatedRoot) {
      return [];
    }
    const diffFile = findDiffFileForPath(diffFiles, target.path, isLeft);
    const walked = walkProvenSymbolMemberChain(
      target.symbols,
      effectiveSubChain,
      target.outline.language,
      queryPosition,
    );
    return walked.map((sym) => ({
      path: target.path,
      line: sym.startLine,
      kind: sym.kind,
      name: sym.name,
      prStatus: symbolPrStatus(diffFile, sym, isLeft),
      match: "member",
    }));
  };

  /**
   * Resolves a module-scope identifier `identName` + `subChain` in `fileOutline` (`filePath`)
   * using `proveModuleBinding` via the resolve job.
   */
  const resolveModuleOrImportInFile = async (
    filePath: string,
    fileOutline: ServerBlobOutline,
    identName: string,
    subChain: readonly string[],
  ): Promise<{
    readonly candidates: DefinitionCandidate[];
    readonly resolvedClass?: {
      readonly classSym: ServerOutlineSymbol;
      readonly filePath: string;
      readonly outline: ServerBlobOutline;
    };
  }> => {
    const modRes = await runResolveOnFile(filePath, 1, 0, {
      moduleBindingName: identName,
      position: "value",
      requireConstForChain: subChain.length > 0,
    });
    const proven = modRes?.moduleBinding ?? null;
    if (!proven) return { candidates: [] };

    if (proven.importMeta) {
      const imp: ProvenImportSpecifier = {
        imported: proven.importMeta.imported,
        source: proven.importMeta.source,
        typeOnly: proven.importMeta.typeOnly,
        ...(proven.importMeta.submoduleChain
          ? { submoduleChain: proven.importMeta.submoduleChain }
          : {}),
      };
      const cands = await resolveProvenImportChain(
        filePath,
        fileOutline.language,
        imp,
        subChain,
        "value",
      );
      if (cands.length === 1 && cands[0]!.kind === "class") {
        const targetOutline = await getCrossOutline(cands[0]!.path);
        const classSym = targetOutline?.symbols.find(
          (s) => s.kind === "class" && s.moduleScope !== false && s.startLine === cands[0]!.line,
        );
        if (targetOutline && classSym) {
          return {
            candidates: cands,
            resolvedClass: { classSym, filePath: cands[0]!.path, outline: targetOutline },
          };
        }
      }
      return { candidates: cands };
    }

    const matchedSyms = matchProvenBindingSymbolsInOutline(fileOutline, proven, "value");
    if (matchedSyms.length !== 1) return { candidates: [] };
    const rootSym = matchedSyms[0]!;

    if (subChain.length === 0) {
      const diffFile = findDiffFileForPath(diffFiles, filePath, isLeft);
      return {
        candidates: [
          {
            path: filePath,
            line: rootSym.startLine,
            kind: rootSym.kind,
            name: rootSym.name,
            prStatus: symbolPrStatus(diffFile, rootSym, isLeft),
            match: "scope",
          },
        ],
        ...(rootSym.kind === "class" && rootSym.moduleScope !== false
          ? { resolvedClass: { classSym: rootSym, filePath, outline: fileOutline } }
          : {}),
      };
    }

    const walked = walkProvenSymbolMemberChain([rootSym], subChain, fileOutline.language);
    const diffFile = findDiffFileForPath(diffFiles, filePath, isLeft);
    return {
      candidates: walked.map((sym) => ({
        path: filePath,
        line: sym.startLine,
        kind: sym.kind,
        name: sym.name,
        prStatus: symbolPrStatus(diffFile, sym, isLeft),
        match: "member",
      })),
      ...(walked.length === 1 && walked[0]!.kind === "class"
        ? { resolvedClass: { classSym: walked[0]!, filePath, outline: fileOutline } }
        : {}),
    };
  };

  // Proven scope, module, receiver, and import resolution when `sameFileOutline` is available.
  if (sameFileOutline !== null) {
    // --- Local binding (chain length 1) ---
    if (binding.kind === "local") {
      if (chain.length === 1) {
        const candidates: DefinitionCandidate[] = binding.ranges.map((r) => {
          const outlineSym = findOutlineSymbolAtLine(sameFileOutline, r.startLine, name);
          if (outlineSym && isSymbolCompatibleWithPosition(outlineSym, position)) {
            return {
              path: req.path,
              line: outlineSym.startLine,
              kind: outlineSym.kind,
              name: outlineSym.name,
              prStatus: symbolPrStatus(sameFileDiff, outlineSym, isLeft),
              match: "scope",
            };
          }
          const syntheticSym: ServerOutlineSymbol = {
            id: `${r.startLine}:local:${name}`,
            kind: "function",
            name,
            startLine: r.startLine,
            headerEndLine: r.startLine,
            endLine: r.endLine,
            children: [],
          };
          return {
            path: req.path,
            line: r.startLine,
            kind: r.kind ?? "variable",
            name,
            prStatus: symbolPrStatus(sameFileDiff, syntheticSym, isLeft),
            match: "scope",
          };
        });
        return {
          name,
          candidates: candidates.slice(0, MAX_DEFINITION_CANDIDATES),
          complete: candidates.length <= MAX_DEFINITION_CANDIDATES,
        };
      }
      // `local` with chain.length > 1 falls through to name-based matching.
    }

    // --- Same-file module binding ---
    if (binding.kind === "module") {
      const rootName = chain[0]!;
      const rootSyms = matchProvenBindingSymbolsInOutline(
        sameFileOutline,
        {
          name: rootName,
          ranges: binding.ranges,
          outerStartLines: binding.outerStartLines,
        },
        position,
      );

      if (chain.length === 1) {
        if (rootSyms.length > 0) {
          const candidates: DefinitionCandidate[] = rootSyms.map((sym) => ({
            path: req.path,
            line: sym.startLine,
            kind: sym.kind,
            name: sym.name,
            prStatus: symbolPrStatus(sameFileDiff, sym, isLeft),
            match: "scope",
          }));
          return {
            name,
            candidates: candidates.slice(0, MAX_DEFINITION_CANDIDATES),
            complete: candidates.length <= MAX_DEFINITION_CANDIDATES,
          };
        }
        const candidates: DefinitionCandidate[] = binding.ranges.map((r) => {
          const syntheticSym: ServerOutlineSymbol = {
            id: `${r.startLine}:module:${name}`,
            kind: "function",
            name,
            startLine: r.startLine,
            headerEndLine: r.startLine,
            endLine: r.endLine,
            children: [],
          };
          return {
            path: req.path,
            line: r.startLine,
            kind: r.kind ?? "variable",
            name,
            prStatus: symbolPrStatus(sameFileDiff, syntheticSym, isLeft),
            match: "scope",
          };
        });
        return {
          name,
          candidates: candidates.slice(0, MAX_DEFINITION_CANDIDATES),
          complete: candidates.length <= MAX_DEFINITION_CANDIDATES,
        };
      }

      const walked = walkProvenSymbolMemberChain(
        rootSyms,
        chain.slice(1),
        sameFileOutline.language,
        position,
      );
      if (walked.length > 0) {
        const candidates: DefinitionCandidate[] = walked.map((sym) => ({
          path: req.path,
          line: sym.startLine,
          kind: sym.kind,
          name: sym.name,
          prStatus: symbolPrStatus(sameFileDiff, sym, isLeft),
          match: "member",
        }));
        return {
          name,
          candidates: candidates.slice(0, MAX_DEFINITION_CANDIDATES),
          complete: candidates.length <= MAX_DEFINITION_CANDIDATES,
        };
      }
    }

    // --- Class receiver (`this`, `#private`, `self`, `cls`) ---
    if (binding.kind === "receiver" && chain.length >= 2) {
      const firstMember = chain[1]!;
      const subSegments = chain.slice(2);
      const isPrivate = binding.receiverKind === "private";
      const enclosingClass = findEnclosingClassSymbol(
        sameFileOutline,
        binding.classRange,
        binding.className,
      );

      if (enclosingClass) {
        let curClass: {
          readonly classSym: ServerOutlineSymbol;
          readonly filePath: string;
          readonly outline: ServerBlobOutline;
        } | null = {
          classSym: enclosingClass,
          filePath: req.path,
          outline: sameFileOutline,
        };
        const visitedClasses = new Set<string>();
        let hops = 0;

        while (curClass && hops <= MAX_INHERITS_HOPS) {
          const classKey = `${curClass.filePath}:${curClass.classSym.startLine}:${curClass.classSym.name}`;
          if (visitedClasses.has(classKey)) break;
          visitedClasses.add(classKey);
          hops++;

          const classResolver = moduleResolverFor(curClass.outline.language, curClass.filePath);
          const members = extractClassMemberSymbols(curClass.classSym, firstMember, {
            resolver: classResolver,
            isStatic: binding.isStatic,
            isPrivate,
          });

          // A member name must be unique within the class body.
          if (members.length > 1) {
            break;
          }

          if (members.length === 1) {
            const memberSym = members[0]!;
            const classDiffFile = findDiffFileForPath(diffFiles, curClass.filePath, isLeft);
            if (subSegments.length === 0) {
              const candidates: DefinitionCandidate[] = [
                {
                  path: curClass.filePath,
                  line: memberSym.startLine,
                  kind: memberSym.kind,
                  name: memberSym.name,
                  prStatus: symbolPrStatus(classDiffFile, memberSym, isLeft),
                  match: "member",
                },
              ];
              return {
                name,
                candidates,
                complete: !crossTransient,
                ...(crossTransient ? { transient: true } : {}),
              };
            }

            // Instance class fields are mutable, so `this.field.x` never walks
            // `memberSym.children` directly; it resolves only when `memberSym.initializerIdent`
            // is recorded on a module-scope class and resolves through `proveModuleBinding`.
            if (curClass.classSym.moduleScope !== false && memberSym.initializerIdent) {
              const initRes = await resolveModuleOrImportInFile(
                curClass.filePath,
                curClass.outline,
                memberSym.initializerIdent,
                subSegments,
              );
              if (initRes.candidates.length > 0) {
                return {
                  name,
                  candidates: initRes.candidates.slice(0, MAX_DEFINITION_CANDIDATES),
                  complete:
                    !crossTransient && initRes.candidates.length <= MAX_DEFINITION_CANDIDATES,
                  ...(crossTransient ? { transient: true } : {}),
                };
              }
            }
            break;
          }

          // Private `#name` (JS/TS) or name-mangled `__x` (Python) never walks base classes
          if (isPrivate) {
            break;
          }

          // Walk `inherits` only when the class is at module scope (`moduleScope !== false`)
          // and has a single static base
          if (curClass.classSym.moduleScope === false) {
            break;
          }
          const inheritsList: readonly string[] | undefined = curClass.classSym.inherits;
          if (!inheritsList || inheritsList.length !== 1) {
            break;
          }
          const baseSpec: string = inheritsList[0]!;
          const baseSegs: string[] = baseSpec.split(".");
          const baseRes = await resolveModuleOrImportInFile(
            curClass.filePath,
            curClass.outline,
            baseSegs[0]!,
            baseSegs.slice(1),
          );
          curClass = baseRes.resolvedClass ?? null;
        }
      }

      // JS/TS `#private` never falls back to name matching
      if (name.startsWith("#")) {
        return {
          name,
          candidates: [],
          complete: !crossTransient,
          ...(crossTransient ? { transient: true } : {}),
        };
      }
    }

    // --- Cross-file import binding ---
    if (binding.kind === "import") {
      const imp: ProvenImportSpecifier = {
        imported: binding.imported,
        source: binding.source,
        typeOnly: binding.typeOnly,
        ...(binding.submoduleChain ? { submoduleChain: binding.submoduleChain } : {}),
      };
      const importCands = await resolveProvenImportChain(
        req.path,
        sameFileOutline.language,
        imp,
        chain.slice(1),
        position,
      );
      if (importCands.length > 0) {
        return {
          name,
          candidates: importCands.slice(0, MAX_DEFINITION_CANDIDATES),
          complete: !crossTransient && importCands.length <= MAX_DEFINITION_CANDIDATES,
          ...(crossTransient ? { transient: true } : {}),
        };
      }
    }
  }

  // Private `#name` identifiers in JS/TS never fall back to name matching.
  if (name.startsWith("#")) {
    return {
      name,
      candidates: [],
      complete: !crossTransient,
      ...(crossTransient ? { transient: true } : {}),
    };
  }

  // --- Name-based fallback (`match: "name"`) ---
  const byName = async (): Promise<DefinitionPayload> => {
    const sameFileRaw = sameFileCandidatesFromOutline(
      sameFileOutline,
      req.line,
      name,
      req.path,
      sameFileDiff,
      isLeft,
    );
    const sameFile: DefinitionCandidate[] = sameFileRaw.map((c) => ({
      ...c,
      match: "name" as const,
    }));

    const { direct, starExports } = resolveOutlineImportsForSymbol(sameFileOutline, req.path, name);
    const aliasedDirect = direct.filter(
      (d) => d.importedName !== name && d.importedName !== "default" && d.importedName !== "*",
    );

    const rootReceiver =
      chain.length > 1 && chain[0] !== "this" && chain[0] !== "super" ? chain[0]! : null;
    const receiverImports =
      rootReceiver !== null
        ? resolveOutlineImportsForSymbol(sameFileOutline, req.path, rootReceiver)
        : { direct: [] as ResolvedImportTarget[], starExports: [] as string[] };

    const grepOutcome = deps.grepFiles
      ? await deps.grepFiles(req.commit, name, req.signal).then(
          (files) => ({ files, ok: true }),
          () => ({ files: [] as readonly string[], ok: false }),
        )
      : { files: [] as readonly string[], ok: true };

    const greppedFromNameSet = new Set(grepOutcome.files);

    const locateTargetPaths = async (item: ResolvedImportTarget): Promise<string[]> => {
      const inGrep = item.paths.filter((p) => greppedFromNameSet.has(p));
      if (inGrep.length > 0) return inGrep;
      if (
        deps.grepFiles &&
        item.importedName !== "default" &&
        item.importedName !== "*" &&
        item.importedName !== name
      ) {
        const pathSet = new Set(item.paths);
        const hits = await deps
          .grepFiles(req.commit, item.importedName, req.signal)
          .catch((): readonly string[] => []);
        const matched = hits.filter((p) => pathSet.has(p));
        if (matched.length > 0) return matched;
      }
      const existing = await firstExisting(item.paths);
      return existing === null ? [] : [existing];
    };

    const extraTargetsToLocate: ResolvedImportTarget[] = [
      ...aliasedDirect,
      ...direct.filter((d) => d.importedName === "default" || d.importedName === "*"),
      ...receiverImports.direct,
      ...(!deps.grepFiles ? direct : []),
    ];

    const extraAdmittedPaths: string[] = [];
    for (const item of extraTargetsToLocate) {
      const located = await locateTargetPaths(item);
      for (const p of located) {
        if (!extraAdmittedPaths.includes(p)) extraAdmittedPaths.push(p);
      }
    }

    const directImportPaths = [
      ...receiverImports.direct.flatMap((d) => d.paths),
      ...direct.flatMap((d) => d.paths),
    ];
    const combinedStarExports = [...new Set([...receiverImports.starExports, ...starExports])];
    const greppedFiles = [...extraAdmittedPaths, ...grepOutcome.files];

    const scopePaths = new Set<string>();
    for (const f of diffFiles) {
      if (f.path) scopePaths.add(f.path);
      if (f.oldPath) scopePaths.add(f.oldPath);
      if (f.displayPath) scopePaths.add(f.displayPath);
    }

    const rankedFiles = rankCandidateFiles({
      currentPath: req.path,
      greppedFiles,
      directImportPaths,
      starExportPaths: combinedStarExports,
      scopePaths,
    });

    const filesCapped = rankedFiles.length > MAX_DEFINITION_FILES;
    const filesComplete = grepOutcome.ok && !filesCapped;
    const cappedFiles = rankedFiles.slice(0, MAX_DEFINITION_FILES);

    // A reader who moved on (the request is gone) has no use for up to 40 parses.
    req.signal?.throwIfAborted();
    await loadCrossOutlines(cappedFiles);

    const crossFileContainerFallback: DefinitionCandidate[] = [];
    const crossFilePlain: DefinitionCandidate[] = [];

    for (const filePath of cappedFiles) {
      const outline = outlineByPath.get(filePath) ?? null;
      if (!outline) continue;
      const diffFile = findDiffFileForPath(diffFiles, filePath, isLeft);

      if (rootReceiver !== null && chain.length > 1) {
        const containerMatches = resolveQualifiedMemberFromOutline(
          outline,
          chain.slice(0, -1),
          name,
          filePath,
          diffFile,
          isLeft,
          undefined,
          "name",
        );
        crossFileContainerFallback.push(...containerMatches);
      }

      const fileNames = new Set([name]);
      for (const impTarget of direct) {
        if (impTarget.importedName !== "*" && impTarget.paths.includes(filePath)) {
          fileNames.add(impTarget.importedName);
        }
      }

      crossFilePlain.push(
        ...collectOutlineMatches(outline, fileNames, filePath, diffFile, isLeft, "name"),
      );
    }

    const mergedCrossFile: DefinitionCandidate[] = [...crossFileContainerFallback];
    for (const cand of crossFilePlain) {
      if (!mergedCrossFile.some((c) => c.path === cand.path && c.line === cand.line)) {
        mergedCrossFile.push(cand);
      }
    }

    const allCandidates = [...sameFile, ...mergedCrossFile];
    const complete =
      !crossTransient && filesComplete && allCandidates.length <= MAX_DEFINITION_CANDIDATES;

    return {
      name,
      candidates: allCandidates.slice(0, MAX_DEFINITION_CANDIDATES),
      complete,
      ...(filesCapped ? { filesCapped: true } : {}),
      ...(crossTransient ? { transient: true } : {}),
    };
  };
  return { byName };
};
