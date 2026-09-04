// Generated-file detection for the churn breakdown (feature 11 of the purr v2
// design). A file counts as "generated" when the repo's `.gitattributes` says
// `linguist-generated=true`, or — absent an explicit attribute either way —
// it matches one of the built-in patterns below. `linguist-generated=false`
// in `.gitattributes` always wins over a built-in match: it is the repo's
// authoritative override.

/**
 * Built-in generated-file patterns. No glob dependency — just three shapes,
 * matched with plain string ops:
 *
 * - A bare name (`"package-lock.json"`) matches by basename, at any depth
 *   in the tree (`src/vendor/package-lock.json` matches).
 * - A name containing `*` with no `/` (`"*.min.js"`, `"*.generated.*"`)
 *   matches by basename: the parts split on `*` must appear in that order —
 *   the first part is a required prefix, the last a required suffix, and
 *   any parts in between must occur (in order) somewhere after it.
 * - A trailing `"dir/**"` matches any path with `dir` as one of its
 *   segments, followed by at least one further segment — i.e. anything
 *   inside a `dir/` directory at any depth (`vendor/**` matches
 *   `a/vendor/b.js`, not a top-level file literally named `vendor`).
 */
export const BUILTIN_GENERATED_PATTERNS: readonly string[] = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "composer.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.pb.go",
  "*_pb2.py",
  "*.generated.*",
  "dist/**",
  "build/**",
  "vendor/**",
  "node_modules/**",
];

const matchesBasenamePattern = (basename: string, pattern: string): boolean => {
  if (!pattern.includes("*")) return basename === pattern;
  const parts = pattern.split("*");
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (!basename.startsWith(first) || !basename.endsWith(last)) return false;
  let cursor = first.length;
  // `first` is already anchored via `startsWith` above — re-searching it here
  // (from right after itself) would wrongly reject patterns like "ab*cd"
  // against "abcd", where "ab" never recurs after position 2. Only the
  // remaining parts (middle segments, then the suffix) need an ordered scan.
  for (const part of parts.slice(1)) {
    if (part === "") continue;
    const index = basename.indexOf(part, cursor);
    if (index === -1) return false;
    cursor = index + part.length;
  }
  return true;
};

const matchesDirPattern = (path: string, pattern: string): boolean => {
  const dir = pattern.slice(0, -"/**".length);
  const segments = path.split("/");
  const index = segments.indexOf(dir);
  return index !== -1 && index < segments.length - 1;
};

const matchesOne = (path: string, pattern: string): boolean => {
  if (pattern.endsWith("/**")) return matchesDirPattern(path, pattern);
  const basename = path.split("/").pop() ?? path;
  return matchesBasenamePattern(basename, pattern);
};

/** Whether `path` matches any of `patterns` (defaulting to the built-ins). */
export const matchesBuiltinPattern = (
  path: string,
  patterns: readonly string[] = BUILTIN_GENERATED_PATTERNS,
): boolean => patterns.some((pattern) => matchesOne(path, pattern));

/**
 * Whether `path` counts as generated, combining `.gitattributes`'
 * `linguist-generated` value (authoritative when set, including an explicit
 * `=false` override) with the built-in pattern fallback.
 */
export const isGeneratedFile = (
  path: string,
  gitattr: boolean | undefined,
  patterns: readonly string[] = BUILTIN_GENERATED_PATTERNS,
): boolean => gitattr ?? matchesBuiltinPattern(path, patterns);
