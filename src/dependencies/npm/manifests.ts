import * as jsonc from "jsonc-parser";
import * as yaml from "yaml";
import type { DeclaredDependency, ManifestReader, WorkspaceInfo } from "../types.ts";
import { classifyDenoImport, classifySpec } from "./specs.ts";

// oxlint-disable-next-line purr/no-adhoc-state -- constant: package.json dependency section keys
const PACKAGE_JSON_DEP_SECTIONS = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scalarToString = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
};

const getBasename = (p: string): string => {
  const parts = p.split(/[/\\]/);
  return parts[parts.length - 1] ?? "";
};

const createLineIndex = (text: string): ((offset: number) => number) => {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
  }
  return (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineStarts[mid]! <= offset) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return high + 1;
  };
};

const parseJsonc = (text: string): { tree: jsonc.Node; value: unknown } => {
  const errors: jsonc.ParseError[] = [];
  const tree = jsonc.parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !tree || tree.type !== "object") {
    throw new Error("Invalid JSON");
  }
  const value = jsonc.parse(text, errors, { allowTrailingComma: true });
  return { tree, value };
};

/** Manifest reader for package.json files. */
export const packageJsonReader: ManifestReader = {
  matches(path: string): boolean {
    return getBasename(path) === "package.json";
  },
  read(text: string, _path: string): DeclaredDependency[] {
    const { tree } = parseJsonc(text);
    const deps: DeclaredDependency[] = [];
    if (!tree.children) return deps;
    const lineAt = createLineIndex(text);

    for (const topProp of tree.children) {
      if (topProp.type !== "property" || !topProp.children) continue;
      const keyNode = topProp.children[0];
      const valNode = topProp.children[1];
      if (!keyNode || !valNode) continue;
      const section = String(keyNode.value);
      if (!PACKAGE_JSON_DEP_SECTIONS.has(section)) continue;
      if (valNode.type !== "object" || !valNode.children) continue;

      for (const depProp of valNode.children) {
        if (depProp.type !== "property" || !depProp.children) continue;
        const depKeyNode = depProp.children[0];
        const depValNode = depProp.children[1];
        if (!depKeyNode || !depValNode) continue;
        const declaredAs = String(depKeyNode.value);
        const spec =
          typeof depValNode.value === "string" ? depValNode.value : String(depValNode.value ?? "");
        const classified = classifySpec(declaredAs, spec);
        deps.push({
          ecosystem: "npm",
          name: classified.name,
          declaredAs,
          section,
          spec,
          range: classified.range,
          source: classified.source,
          line: lineAt(depKeyNode.offset),
        });
      }
    }
    return deps;
  },
  workspaceInfo(text: string, _path: string): WorkspaceInfo {
    const { value } = parseJsonc(text);
    const obj = isRecord(value) ? value : {};
    const name = typeof obj.name === "string" ? obj.name : null;
    let memberGlobs: string[] = [];
    if (Array.isArray(obj.workspaces)) {
      memberGlobs = obj.workspaces.filter((s): s is string => typeof s === "string");
    } else if (isRecord(obj.workspaces) && Array.isArray(obj.workspaces.packages)) {
      memberGlobs = obj.workspaces.packages.filter((s): s is string => typeof s === "string");
    }
    return { name, memberGlobs };
  },
};

/** Manifest reader for deno.json and deno.jsonc files. */
export const denoJsonReader: ManifestReader = {
  matches(path: string): boolean {
    const base = getBasename(path);
    return base === "deno.json" || base === "deno.jsonc";
  },
  read(text: string, _path: string): DeclaredDependency[] {
    const { tree } = parseJsonc(text);
    const deps: DeclaredDependency[] = [];
    if (!tree.children) return deps;
    const lineAt = createLineIndex(text);

    for (const topProp of tree.children) {
      if (topProp.type !== "property" || !topProp.children) continue;
      const keyNode = topProp.children[0];
      const valNode = topProp.children[1];
      if (!keyNode || !valNode) continue;
      const section = String(keyNode.value);
      if (section !== "imports") continue;
      if (valNode.type !== "object" || !valNode.children) continue;

      for (const importProp of valNode.children) {
        if (importProp.type !== "property" || !importProp.children) continue;
        const importKeyNode = importProp.children[0];
        const importValNode = importProp.children[1];
        if (!importKeyNode || !importValNode) continue;
        const declaredAs = String(importKeyNode.value);
        const spec =
          typeof importValNode.value === "string"
            ? importValNode.value
            : String(importValNode.value ?? "");
        const classified = classifyDenoImport(spec);
        if (!classified) continue;

        deps.push({
          ecosystem: "npm",
          name: classified.name,
          declaredAs,
          section: "imports",
          spec,
          range: classified.range,
          source: classified.source,
          line: lineAt(importKeyNode.offset),
        });
      }
    }
    return deps;
  },
  workspaceInfo(text: string, _path: string): WorkspaceInfo {
    const { value } = parseJsonc(text);
    const obj = isRecord(value) ? value : {};
    const name = typeof obj.name === "string" ? obj.name : null;
    let memberGlobs: string[] = [];
    if (Array.isArray(obj.workspace)) {
      memberGlobs = obj.workspace.filter((s): s is string => typeof s === "string");
    } else if (isRecord(obj.workspace) && Array.isArray(obj.workspace.members)) {
      memberGlobs = obj.workspace.members.filter((s): s is string => typeof s === "string");
    }
    return { name, memberGlobs };
  },
};

/** pnpm-workspace.yaml `packages` globs. */
export const readPnpmWorkspaceGlobs = (pnpmWorkspaceYaml: string): string[] => {
  const doc = yaml.parseDocument(pnpmWorkspaceYaml);
  if (doc.errors.length > 0) {
    throw new Error(doc.errors[0]?.message ?? "Invalid YAML");
  }
  if (!doc.contents) return [];
  const obj: unknown = doc.toJS();
  if (!isRecord(obj)) return [];
  const pkgs = obj.packages;
  if (!Array.isArray(pkgs)) return [];
  return pkgs.filter((s): s is string => typeof s === "string");
};

/** pnpm catalogs at one side: catalog name → (package → range). "default" for `catalog:`. */
export const readPnpmCatalogs = (pnpmWorkspaceYaml: string): Map<string, Map<string, string>> => {
  const doc = yaml.parseDocument(pnpmWorkspaceYaml);
  if (doc.errors.length > 0) {
    throw new Error(doc.errors[0]?.message ?? "Invalid YAML");
  }
  const result = new Map<string, Map<string, string>>();
  if (!doc.contents) return result;
  const obj: unknown = doc.toJS();
  if (!isRecord(obj)) return result;

  if (isRecord(obj.catalog)) {
    const defaultMap = new Map<string, string>();
    for (const [pkg, range] of Object.entries(obj.catalog)) {
      if (typeof range === "string") {
        defaultMap.set(pkg, range);
      }
    }
    result.set("default", defaultMap);
  }

  if (isRecord(obj.catalogs)) {
    for (const [catName, catObj] of Object.entries(obj.catalogs)) {
      if (isRecord(catObj)) {
        const catMap = new Map<string, string>();
        for (const [pkg, range] of Object.entries(catObj)) {
          if (typeof range === "string") {
            catMap.set(pkg, range);
          }
        }
        result.set(catName, catMap);
      }
    }
  }

  return result;
};

/** Manifest reader for pnpm-workspace.yaml files. */
export const pnpmWorkspaceReader: ManifestReader = {
  matches(path: string): boolean {
    return getBasename(path) === "pnpm-workspace.yaml";
  },
  read(text: string, _path: string): DeclaredDependency[] {
    const lineCounter = new yaml.LineCounter();
    const doc = yaml.parseDocument(text, { lineCounter });
    if (doc.errors.length > 0) {
      throw new Error(doc.errors[0]?.message ?? "Invalid YAML");
    }
    const deps: DeclaredDependency[] = [];
    if (!doc.contents || !yaml.isMap(doc.contents)) return deps;

    for (const pair of doc.contents.items) {
      if (!yaml.isScalar(pair.key)) continue;
      const topKey = scalarToString(pair.key.value);

      if (topKey === "catalog" && yaml.isMap(pair.value)) {
        for (const item of pair.value.items) {
          if (!yaml.isScalar(item.key) || !item.key.range || !yaml.isScalar(item.value)) continue;
          const declaredAs = scalarToString(item.key.value);
          const spec = scalarToString(item.value.value);
          const line = lineCounter.linePos(item.key.range[0]).line;
          deps.push({
            ecosystem: "npm",
            name: declaredAs,
            declaredAs,
            section: "catalog",
            spec,
            range: spec,
            source: "registry",
            line,
          });
        }
      } else if (topKey === "catalogs" && yaml.isMap(pair.value)) {
        for (const catPair of pair.value.items) {
          if (!yaml.isScalar(catPair.key) || !yaml.isMap(catPair.value)) continue;
          const catName = scalarToString(catPair.key.value);
          const section = `catalogs.${catName}`;
          for (const item of catPair.value.items) {
            if (!yaml.isScalar(item.key) || !item.key.range || !yaml.isScalar(item.value)) continue;
            const declaredAs = scalarToString(item.key.value);
            const spec = scalarToString(item.value.value);
            const line = lineCounter.linePos(item.key.range[0]).line;
            deps.push({
              ecosystem: "npm",
              name: declaredAs,
              declaredAs,
              section,
              spec,
              range: spec,
              source: "registry",
              line,
            });
          }
        }
      }
    }
    return deps;
  },
  workspaceInfo(text: string, _path: string): WorkspaceInfo {
    return {
      name: null,
      memberGlobs: readPnpmWorkspaceGlobs(text),
    };
  },
};

/** All manifest readers in the npm ecosystem. */
export const NPM_MANIFEST_READERS: readonly ManifestReader[] = [
  packageJsonReader,
  denoJsonReader,
  pnpmWorkspaceReader,
];
