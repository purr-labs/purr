// Pure tree-building for the file pane's collapsible directory view. Built
// from the same visible-file list the flat view uses (filter + hide-reviewed
// apply identically in both modes) — this module only turns that flat list
// into nested directory nodes, and answers the questions the UI and keyboard
// nav need about which parts of the tree are currently visible.

import type { FileView } from "@purr/api-types";

export interface DirNode {
  kind: "dir";
  /** The full path this node represents, e.g. "src/lib" once chains are compressed. */
  key: string;
  /** The segment(s) shown for this node — more than one when a single-child chain
   * of directories ("a/b/c") is compressed into it. */
  label: string;
  children: TreeNode[];
  fileCount: number;
  reviewedCount: number;
}

export interface FileNode {
  kind: "file";
  file: FileView;
}

export type TreeNode = DirNode | FileNode;

interface RawDir {
  dirs: Map<string, RawDir>;
  files: FileView[];
}

const emptyRaw = (): RawDir => ({ dirs: new Map(), files: [] });

const rawTree = (files: FileView[]): RawDir => {
  const root = emptyRaw();
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.get(part);
      if (!next) {
        next = emptyRaw();
        node.dirs.set(part, next);
      }
      node = next;
    }
    node.files.push(file);
  }
  return root;
};

const aggregate = (children: TreeNode[]): { fileCount: number; reviewedCount: number } =>
  children.reduce(
    (total, child) =>
      child.kind === "file"
        ? {
            fileCount: total.fileCount + 1,
            reviewedCount: total.reviewedCount + (child.file.reviewed ? 1 : 0),
          }
        : {
            fileCount: total.fileCount + child.fileCount,
            reviewedCount: total.reviewedCount + child.reviewedCount,
          },
    { fileCount: 0, reviewedCount: 0 },
  );

/**
 * Builds one directory level's children: subdirectories (alphabetical, with single-child
 * chains compressed into one node — "a/b/c" style, like GitHub/VS Code) followed by that
 * directory's own files, in the order they were given.
 */
const buildChildren = (raw: RawDir, prefix: string): TreeNode[] => {
  const dirEntries = [...raw.dirs.entries()].toSorted(([a], [b]) => a.localeCompare(b));
  const dirNodes: DirNode[] = dirEntries.map(([name, first]) => {
    let label = name;
    let node = first;
    while (node.files.length === 0 && node.dirs.size === 1) {
      const only = [...node.dirs.entries()][0];
      if (!only) break;
      const [childName, childNode] = only;
      label += `/${childName}`;
      node = childNode;
    }
    const key = prefix ? `${prefix}/${label}` : label;
    const children = buildChildren(node, key);
    const { fileCount, reviewedCount } = aggregate(children);
    return { kind: "dir", key, label, children, fileCount, reviewedCount };
  });
  const fileNodes: FileNode[] = raw.files.map((file) => ({ kind: "file", file }));
  return [...dirNodes, ...fileNodes];
};

/** Builds the collapsible-tree view of `files`. */
export const buildTree = (files: FileView[]): TreeNode[] => buildChildren(rawTree(files), "");

export interface TreeRow {
  depth: number;
  node: TreeNode;
}

/**
 * Flattens the tree into render rows, honoring `collapsedDirs`: a collapsed directory's
 * own row still renders (so it can be reopened), but its descendants are skipped. When
 * `expandAll` is set (filtering is active) collapse state is ignored, so matches and their
 * ancestor directories always show.
 */
export const visibleRows = (
  nodes: TreeNode[],
  collapsedDirs: ReadonlySet<string>,
  expandAll = false,
  depth = 0,
): TreeRow[] =>
  nodes.flatMap((node): TreeRow[] => {
    if (node.kind === "file") return [{ depth, node }];
    const row: TreeRow = { depth, node };
    if (!expandAll && collapsedDirs.has(node.key)) return [row];
    return [row, ...visibleRows(node.children, collapsedDirs, expandAll, depth + 1)];
  });

/** The files reachable without expanding any collapsed directory — the order j/k should
 * traverse in tree mode (files inside a collapsed directory are skipped, not visible). */
export const visibleFilesInTree = (
  nodes: TreeNode[],
  collapsedDirs: ReadonlySet<string>,
  expandAll = false,
): FileView[] =>
  visibleRows(nodes, collapsedDirs, expandAll)
    .filter((row): row is TreeRow & { node: FileNode } => row.node.kind === "file")
    .map((row) => row.node.file);

/**
 * The directory keys (root to leaf) that must be expanded for `path` to be visible, or
 * null if `path` isn't in the tree at all.
 */
export const ancestorDirKeys = (nodes: TreeNode[], path: string): string[] | null => {
  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.file.path === path) return [];
      continue;
    }
    const found = ancestorDirKeys(node.children, path);
    if (found) return [node.key, ...found];
  }
  return null;
};
