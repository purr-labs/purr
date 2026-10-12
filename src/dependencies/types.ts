/** Package manager ecosystem identifier. */
export type EcosystemId = "npm" | "docker";

/** Source classification of a declared dependency specification. */
export type SpecSource =
  | "registry"
  | "catalog"
  | "workspace"
  | "file"
  | "link"
  | "git"
  | "url"
  | "other";

/** A direct dependency declaration extracted from a package manifest. */
export interface DeclaredDependency {
  ecosystem: EcosystemId;
  name: string; // registry name after alias resolution ("" when unknown)
  declaredAs: string;
  section: string;
  spec: string;
  range: string | null;
  source: SpecSource;
  line: number; // 1-based
}

/** Workspace package name and member directory globs declared by a manifest. */
export interface WorkspaceInfo {
  name: string | null;
  memberGlobs: string[];
}

/** Manifest reader extracting declared dependencies and workspace layout. */
export interface ManifestReader {
  matches(path: string): boolean;
  read(text: string, path: string): DeclaredDependency[];
  workspaceInfo(text: string, path: string): WorkspaceInfo;
}

/** Resolution result of a declared dependency against a lockfile. */
export type LockAnswer =
  | { kind: "version"; version: string }
  | { kind: "stale" }
  | { kind: "workspace" }
  | { kind: "absent" };

/** A single package entry declared in a lockfile. */
export interface LockEntry {
  name: string; // registry name (alias resolved)
  version: string; // exact, peer suffix removed
  line: number; // 1-based line of the entry's key
  versionLine: number; // 1-based line of the entry's version field; = line when the version is in the key
  source: "registry" | "git" | "url" | "file" | "link" | "workspace";
  registryHost: string | null;
  installScripts: boolean | null; // null = the format does not record it
}

/** Lockfile reader parsing lockfiles and resolving locked dependency versions. */
export interface LockfileReader<P = unknown> {
  names: readonly string[];
  parse(text: string): P;
  resolve(lock: P, importer: string, dep: DeclaredDependency): LockAnswer;
  entries(text: string): LockEntry[] | null;
}
