/**
 * The git configuration purr pins on every command whose output it parses.
 *
 * What purr shows, counts and sends to GitHub must not depend on the user's or
 * the repository's git configuration: `diff.algorithm` changes which lines are
 * paired, `diff.interHunkContext` merges hunks and shifts the numeric position
 * sent to GitHub, `core.bigFileThreshold` turns text binary, `diff.noprefix`
 * changes the headers the parser reads. Each pin below resets one such key to
 * git's default, as a global `-c` (scalar config) or as the subcommand option
 * git documents as its override.
 *
 * Purr still honors what declares how a file is diffed: attributes, and the
 * configuration of the diff driver an attribute selects, as each command's
 * environment exposes them (line history keeps `walkEnv`'s isolation). For the
 * same blobs, attributes and visible driver configuration, a command's output
 * is git's default.
 *
 * A key the oldest supported git does not know is harmless as `-c`.
 */

const pairs = (entries: readonly string[]): readonly string[] =>
  entries.flatMap((entry) => ["-c", entry]);

/** For every command that compares trees or blobs, in any output format. */
export const COMPARE_PINS: readonly string[] = pairs([
  // Which lines pair, in patches and in numstat counts alike.
  "diff.algorithm=myers",
  // Merges nearby hunks; shifts GitHub's numeric `position`.
  "diff.interHunkContext=0",
  // Git's default since 2.14; an older user setting can move hunk boundaries.
  "diff.indentHeuristic=true",
  // Would make paths relative to the working directory.
  "diff.relative=false",
  "diff.renames=true",
  "diff.renameLimit=1000",
  // A low threshold turns large text files binary.
  "core.bigFileThreshold=512m",
  // The parser decodes C-quoted paths; `false` would print raw bytes.
  "core.quotePath=true",
  "color.ui=never",
  // `log` and `diff` would print a submodule's commit list instead of a gitlink.
  "diff.submodule=short",
  // Reorders name-status and numstat as well as patches. As config rather than
  // `-O`, so the `log` that `range-diff` runs inherits it too; an empty value
  // is read as a file name and fails.
  "diff.orderFile=/dev/null",
]);

/**
 * Options for the same commands. `--ignore-submodules=none` also overrides a
 * `.gitmodules` `ignore` setting, which no `-c` reaches.
 */
export const COMPARE_OPTIONS: readonly string[] = ["--ignore-submodules=none"];

/** Extra pins for commands whose patch text purr parses. */
export const PATCH_PINS: readonly string[] = pairs([
  // Would print an empty context line as "" instead of " ".
  "diff.suppressBlankEmpty=false",
  // Would change the a/ b/ prefixes the parser reads.
  "diff.mnemonicPrefix=false",
  "diff.noprefix=false",
]);

/** Explicit prefixes; `--default-prefix` needs git 2.41, purr supports older. */
export const PATCH_OPTIONS: readonly string[] = ["--src-prefix=a/", "--dst-prefix=b/"];

/** For `show` and `log`, including the metadata reads beside a parsed history. */
export const LOG_PINS: readonly string[] = pairs([
  // `false` empties a root commit's file list.
  "log.showRoot=true",
  // `true` prefixes a signed commit's formatted fields with verification text.
  "log.showSignature=false",
]);

/** For blame, which takes none of the diff pins. Purr reads the porcelain `boundary` field. */
export const BLAME_PINS: readonly string[] = pairs(["blame.showRoot=false"]);
