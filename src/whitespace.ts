/**
 * Which files keep their indentation when the reader hides whitespace
 * changes. In these languages indentation is syntax (Python blocks, YAML
 * nesting, Makefile recipes, Haskell layout), so ignoring all whitespace
 * would hide real changes: a line dedented out of a block would read as
 * unchanged. They hide only trailing whitespace (`eol`); every other file
 * hides all of it (`all`). The server owns this rule; each diff file it sends
 * says which treatment it got (`DiffFile.whitespace`).
 */

import type { DiffFile } from "@purr/api-types";
import { hideWhitespace, type HiddenFile, type WhitespacePolicy } from "./hideWhitespace.ts";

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

/** Whether indentation is syntax in the file at `path`. */
export const whitespaceSignificant = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    SIGNIFICANT_NAMES.includes(name) || SIGNIFICANT_EXTENSIONS.some((ext) => name.endsWith(ext))
  );
};

/** Pathspecs (git glob magic) naming exactly the files `whitespaceSignificant` accepts. */
export const SIGNIFICANT_PATHSPECS: readonly string[] = [
  ...SIGNIFICANT_EXTENSIONS.map((ext) => `:(glob)**/*${ext}`),
  ...SIGNIFICANT_NAMES.map((name) => `:(glob)**/${name}`),
];

/** Pathspecs naming every other file. */
export const OTHER_PATHSPECS: readonly string[] = [
  ":(glob)**",
  ...SIGNIFICANT_EXTENSIONS.map((ext) => `:(exclude,glob)**/*${ext}`),
  ...SIGNIFICANT_NAMES.map((name) => `:(exclude,glob)**/${name}`),
];

export interface RenamePathPair {
  oldPath?: string | null;
  path: string | null;
}

/** Git's own file order: by path, a deleted file by its old path. */
export const byDiffPath = <T extends { oldPath?: string | null; path: string | null }>(
  a: T,
  b: T,
): number => {
  const left = a.path ?? a.oldPath ?? "";
  const right = b.path ?? b.oldPath ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
};

/** Renames whose two names fall on different sides of whitespace.ts's rule, as [oldPath, path]. */
export const crossingRenames = (files: Iterable<RenamePathPair>): string[][] => {
  const seen = new Set<string>();
  const crossing: string[][] = [];
  for (const file of files) {
    if (!file.oldPath || !file.path || file.oldPath === file.path || seen.has(file.path)) continue;
    seen.add(file.path);
    if (whitespaceSignificant(file.oldPath) !== whitespaceSignificant(file.path)) {
      crossing.push([file.oldPath, file.path]);
    }
  }
  return crossing;
};

export interface HiddenWhitespacePlan {
  readonly hiddenPathspecs: readonly string[];
  readonly keptPaths: readonly string[];
  readonly keptPathspecs: readonly string[];
}

/**
 * Pathspecs and crossing-rename path lists for a whole-scope hidden-whitespace
 * diff: `-w` over non-significant files (excluding crossing renames) and
 * `--ignore-space-at-eol` over indentation-significant files plus crossing renames.
 */
export const hiddenWhitespacePlan = (
  crossing: readonly (readonly string[])[] = [],
): HiddenWhitespacePlan => {
  const moved = crossing.flat();
  return {
    hiddenPathspecs: [...OTHER_PATHSPECS, ...moved.map((name) => `:(exclude,literal)${name}`)],
    keptPaths: moved,
    keptPathspecs: SIGNIFICANT_PATHSPECS,
  };
};

/** The whitespace policy for `file`: `eol` when either of its names is significant. */
export const policyFor = (file: Pick<DiffFile, "oldPath" | "path">): WhitespacePolicy =>
  (file.path !== null && whitespaceSignificant(file.path)) ||
  (file.oldPath !== null && whitespaceSignificant(file.oldPath))
    ? "eol"
    : "all";

/** One file of a shown diff, with its hidden view when whitespace is hidden. */
export interface DiffEntry<F extends DiffFile = DiffFile> {
  shown: F;
  /** The derivation's answer; null when whitespace is shown. */
  hidden: HiddenFile | null;
}

/**
 * A shown file's entry at the context it was diffed with: the one place the
 * hidden view is derived for display and review (design 2026-12-09 §4.1).
 */
export const diffEntryFor = <F extends DiffFile>(
  shown: F,
  context: number,
  hide: boolean,
): DiffEntry<F> => ({
  shown,
  hidden: hide ? hideWhitespace(shown, policyFor(shown), context) : null,
});

/** Every shown file. */
export const shownFilesOf = (entries: readonly DiffEntry[]): DiffFile[] =>
  entries.map((entry) => entry.shown);

/**
 * The files the diff pane lists: each hidden view, a suppressed file left out
 * (as `-w` leaves it out); the shown file when whitespace is shown.
 */
export const hiddenFilesOf = (entries: readonly DiffEntry[]): DiffFile[] =>
  entries.flatMap((entry) => {
    if (entry.hidden === null) return [entry.shown];
    return entry.hidden.file === null ? [] : [entry.hidden.file];
  });

/**
 * The review overlay: every shown file, in order and with its identity, with
 * the hidden view's hunks and counts, or none for a suppressed file. Both
 * modes see the same files with the same identity and blobs.
 */
export const overlayFilesOf = <F extends DiffFile>(entries: readonly DiffEntry<F>[]): F[] =>
  entries.map(({ shown, hidden }) => {
    if (hidden === null) return shown;
    const file = hidden.file;
    return {
      ...shown,
      hunks: file?.hunks ?? [],
      additions: file?.additions ?? 0,
      deletions: file?.deletions ?? 0,
      whitespace: policyFor(shown) === "all" ? "hidden" : "indentation",
    };
  });

/** Whether a file named by one of `names` (either side) was suppressed by the hidden view. */
export const suppressedOf = (entries: readonly DiffEntry[], names: readonly string[]): boolean =>
  entries.some(
    (entry) =>
      entry.hidden !== null &&
      entry.hidden.file === null &&
      ((entry.shown.path !== null && names.includes(entry.shown.path)) ||
        (entry.shown.oldPath !== null && names.includes(entry.shown.oldPath))),
  );
