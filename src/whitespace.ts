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
