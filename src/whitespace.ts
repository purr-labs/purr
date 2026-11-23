/**
 * Which files keep their indentation when the reader hides whitespace
 * changes. In these languages indentation is syntax (Python blocks, YAML
 * nesting, Makefile recipes, Haskell layout), so `git diff -w` would hide
 * real changes: a line dedented out of a block would read as unchanged. They
 * get `--ignore-space-at-eol` instead, which hides only trailing whitespace;
 * every other file keeps `-w`. The server owns this rule; each diff file it
 * sends says which treatment it got (`DiffFile.whitespace`).
 */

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
