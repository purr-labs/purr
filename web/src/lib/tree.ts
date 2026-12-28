// Pure tree-building for the file pane's collapsible directory view. Built
// from the same visible-file list the flat view uses (filter + hide-reviewed
// apply identically in both modes) — this module only turns that flat list
// into nested directory nodes, and answers the questions the UI and keyboard
// nav need about which parts of the tree are currently visible.

import type { ChurnFileEntry, ChurnPayload, FileView } from "@purr/api-types";

import { defaultSortDirection, type FileSortMode, type SortDirection } from "./files.ts";
import { isGoneKey, shownPath } from "./gonePath.ts";
import { countsForReview } from "./reviewProgress.ts";
import { aggregateSuffixes } from "./suffix.ts";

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
  /**
   * Files reviewed, with any covered line, or with a changed-since entry
   * standing: what makes the folder's checkbox partial
   * (changed-since-noise spec §4).
   */
  touchedCount: number;
  /** This subtree's additions/deletions, split hand-written vs generated — the
   * folder churn widget's data, aggregated client-side from its files' own
   * per-file churn (feature 19); no extra server round trip. */
  churn: ChurnPayload;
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
    const parts = shownPath(file.path).split("/");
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

/** Whether a file is reviewed or has any review in its view (§4's "touched"). */
export const isTouched = (file: FileView): boolean =>
  file.reviewed || (file.coverage?.covered ?? 0) > 0 || (file.coverage?.outstanding ?? 0) > 0;

const aggregate = (
  children: TreeNode[],
): { fileCount: number; reviewedCount: number; touchedCount: number } =>
  children.reduce(
    (total, child) => {
      if (child.kind === "file") {
        const count = countsForReview(child.file);
        return {
          fileCount: total.fileCount + (count ? 1 : 0),
          reviewedCount: total.reviewedCount + (count && child.file.reviewed ? 1 : 0),
          touchedCount: total.touchedCount + (count && isTouched(child.file) ? 1 : 0),
        };
      }
      return {
        fileCount: total.fileCount + child.fileCount,
        reviewedCount: total.reviewedCount + child.reviewedCount,
        touchedCount: total.touchedCount + child.touchedCount,
      };
    },
    { fileCount: 0, reviewedCount: 0, touchedCount: 0 },
  );

/** One file's own churn, in the same hand-written-vs-generated shape as a
 * folder's or the header's — the atom `aggregateChurn` sums up from.
 * `suffixes` is left empty here: `aggregateChurn` recomputes the suffix
 * breakdown fresh from the subtree's flat file list (`collectFiles`) rather
 * than merging per-file entries, so this field is never read. */
const churnOfFile = (file: FileView): ChurnPayload => {
  const entry: ChurnFileEntry = {
    path: file.path,
    additions: file.additions,
    deletions: file.deletions,
  };
  return file.generated
    ? {
        handwritten: { additions: 0, deletions: 0 },
        generated: {
          additions: file.additions,
          deletions: file.deletions,
          totalFiles: 1,
          files: [entry],
        },
        suffixes: [],
      }
    : {
        handwritten: { additions: file.additions, deletions: file.deletions },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      };
};

/** Every file reachable under `nodes`, recursing into subdirectories — the
 * flat list `aggregateChurn` derives a subtree's suffix breakdown from. */
const collectFiles = (nodes: TreeNode[]): FileView[] =>
  nodes.flatMap((node) => (node.kind === "file" ? [node.file] : collectFiles(node.children)));

/**
 * Sums a directory's children's churn — hand-written and generated totals
 * both add straightforwardly; the generated file list concatenates and is
 * re-sorted by descending churn (same order the server uses for the header),
 * so the folder tooltip's "+N more" cap always drops the least-churned files
 * first, no matter which subdirectory they came from. `suffixes` is
 * recomputed fresh from the subtree's flat file list (`collectFiles`) via
 * the same `aggregateSuffixes` helper the server uses on its numstats —
 * simpler and more accurate than merging each child's already-capped
 * suffix list (which would risk conflating distinct "other" rollups).
 */
const aggregateChurn = (nodes: TreeNode[]): ChurnPayload => {
  // What a push took from a gone file is not a change of this diff.
  const children = nodes.filter((node) => node.kind === "dir" || !isGoneKey(node.file.path));
  const churns = children.map((child) =>
    child.kind === "file" ? churnOfFile(child.file) : child.churn,
  );
  const handwritten = churns.reduce(
    (sum, c) => ({
      additions: sum.additions + c.handwritten.additions,
      deletions: sum.deletions + c.handwritten.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
  const generatedTotals = churns.reduce(
    (sum, c) => ({
      additions: sum.additions + c.generated.additions,
      deletions: sum.deletions + c.generated.deletions,
      totalFiles: sum.totalFiles + c.generated.totalFiles,
    }),
    { additions: 0, deletions: 0, totalFiles: 0 },
  );
  const files = churns
    .flatMap((c) => c.generated.files)
    .toSorted(
      (a, b) =>
        b.additions + b.deletions - (a.additions + a.deletions) || a.path.localeCompare(b.path),
    );
  const changed = collectFiles(children).filter(({ path }) => !isGoneKey(path));
  const suffixes = aggregateSuffixes(
    changed.map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
    })),
  );
  return { handwritten, generated: { ...generatedTotals, files }, suffixes };
};

/** A directory's own churn total (handwritten + generated, additions + deletions) — what
 * "size" sort ranks sibling directories by. */
const churnTotal = (churn: ChurnPayload): number =>
  churn.handwritten.additions +
  churn.handwritten.deletions +
  churn.generated.additions +
  churn.generated.deletions;

/**
 * Builds one directory level's children: subdirectories, with single-child chains
 * compressed into one node ("a/b/c" style, like GitHub/VS Code), followed by that
 * directory's own files (already in the caller's chosen order — see `buildTree`).
 * Sibling directories order alphabetically in "path" mode (reversed when `direction` is
 * "desc"), or by churn total (descending by default, ascending when `direction` is "asc";
 * ties always broken alphabetically) in "size" mode, matching how files are ranked.
 */
const buildChildren = (
  raw: RawDir,
  prefix: string,
  sortMode: FileSortMode,
  direction: SortDirection,
): TreeNode[] => {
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
    const children = buildChildren(node, key, sortMode, direction);
    const { fileCount, reviewedCount, touchedCount } = aggregate(children);
    const churn = aggregateChurn(children);
    return { kind: "dir", key, label, children, fileCount, reviewedCount, touchedCount, churn };
  });
  const orderedDirNodes =
    sortMode === "size"
      ? dirNodes.toSorted(
          (a, b) =>
            (direction === "asc"
              ? churnTotal(a.churn) - churnTotal(b.churn)
              : churnTotal(b.churn) - churnTotal(a.churn)) || a.key.localeCompare(b.key),
        )
      : direction === "desc"
        ? dirNodes.toReversed()
        : dirNodes;
  const fileNodes: FileNode[] = raw.files.map((file) => ({ kind: "file", file }));
  return [...orderedDirNodes, ...fileNodes];
};

export interface FileSetSummary {
  fileCount: number;
  reviewedCount: number;
  touchedCount: number;
  churn: ChurnPayload;
  /** Counted file paths (`countsForReview`), in `files` order — what a bulk mark toggles. */
  paths: string[];
}

/**
 * Aggregates counts, churn, and reviewable paths over an arbitrary file set
 * (such as the scope's current filter matches for the pinned `/` row) using
 * the exact same rules `DirNode` uses for a directory subtree.
 */
export const summarizeFiles = (files: readonly FileView[]): FileSetSummary => {
  const nodes: TreeNode[] = files.map((file) => ({ kind: "file", file }));
  return {
    ...aggregate(nodes),
    churn: aggregateChurn(nodes),
    paths: files.filter(countsForReview).map((file) => file.path),
  };
};

/** Builds the collapsible-tree view of `files` — pass the same `sortMode`/`direction` used
 * to produce `files` (see `sortFiles`/`visibleFiles`) so per-directory file order and
 * sibling directory order agree with the flat view's ranking. */
export const buildTree = (
  files: FileView[],
  sortMode: FileSortMode = "path",
  direction: SortDirection = defaultSortDirection(sortMode),
): TreeNode[] => buildChildren(rawTree(files), "", sortMode, direction);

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

/**
 * Every file's path in a directory node's subtree, recursing into nested subdirectories —
 * the same set the node's `fileCount`/`reviewedCount` badge aggregates over. Used to mark
 * (or unmark) a whole folder as viewed in one bulk action: the folder checkbox toggles
 * exactly these paths, so the badge and the checkbox always agree about what "this folder"
 * means, filter/hide-reviewed included (the tree is built from the same visible-file list
 * in both modes — see the module doc comment).
 */
export const filePathsInDir = (dir: DirNode): string[] =>
  collectFiles(dir.children)
    .filter(countsForReview)
    .map((file) => file.path);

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
