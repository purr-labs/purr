// Generated-file detection for the churn breakdown (feature 11 of the purr v2
// design). A file counts as "generated" when the repo's `.gitattributes` says
// `linguist-generated=true`, or — absent an explicit attribute either way —
// it matches one of the built-in patterns below. `linguist-generated=false`
// in `.gitattributes` always wins over a built-in match: it is the repo's
// authoritative override.

/**
 * Built-in generated-file patterns. No glob dependency — just four shapes,
 * matched with plain string ops:
 *
 * - A bare name (`"package-lock.json"`) matches by basename, at any depth
 *   in the tree (`src/vendor/package-lock.json` matches).
 * - A name containing `*` with no `/` (`"*.min.js"`, `"*.generated.*"`)
 *   matches by basename: the parts split on `*` must appear in that order —
 *   the first part is a required prefix, the last a required suffix, and
 *   any parts in between must occur (in order) somewhere after it.
 * - A trailing `"dir/**"` (one or more `/`-separated segments before the
 *   `/**`) matches any path that contains those segments consecutively,
 *   followed by at least one further segment — i.e. anything inside that
 *   directory at any depth (`vendor/**` matches `a/vendor/b.js`, not a
 *   top-level file literally named `vendor`; `gradle/wrapper/**` matches
 *   `gradle/wrapper/gradle-wrapper.jar` but not a lone `wrapper/x` without
 *   the preceding `gradle` segment).
 * - A path containing `/` that does *not* end in `/**` (`"db/schema.rb"`)
 *   matches one specific file at one specific relative location: the
 *   path's trailing segments must equal the pattern's segments exactly, at
 *   any depth from the repo root (`app/db/schema.rb` matches). This exists
 *   because neither of the other shapes can express "this one file, here"
 *   without being either too narrow (bare basename would also catch an
 *   unrelated top-level `schema.rb`) or too broad (`db/**` would swallow
 *   every hand-written file under `db/`, e.g. migrations).
 */
export const BUILTIN_GENERATED_PATTERNS: readonly string[] = [
  // --- JS / TS -------------------------------------------------------
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.generated.*",
  "dist/**",
  "build/**",
  ".next/**",
  ".nuxt/**",
  "node_modules/**",
  "__snapshots__/**",

  // --- Rust ------------------------------------------------------------
  "Cargo.lock",

  // --- Go ----------------------------------------------------------------
  "go.sum",
  "go.work.sum",
  "vendor/**",
  "*.pb.go",
  "*_generated.go",
  "zz_generated*.go",
  "*.gen.go",

  // --- Python --------------------------------------------------------
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "pdm.lock",
  "*_pb2.py",
  "*_pb2_grpc.py",

  // --- Ruby ------------------------------------------------------------
  "Gemfile.lock",
  "db/schema.rb",
  "db/structure.sql",

  // --- PHP -------------------------------------------------------------
  "composer.lock",

  // --- JVM (Java/Kotlin/Gradle/Maven) ---------------------------------
  "gradle.lockfile",
  "gradlew",
  "gradlew.bat",
  "gradle/wrapper/**",
  "mvnw",
  "mvnw.cmd",

  // --- Swift / Objective-C ---------------------------------------------
  "Package.resolved",
  "Podfile.lock",
  "Cartfile.resolved",
  "project.pbxproj",

  // --- .NET --------------------------------------------------------------
  "packages.lock.json",
  "*.Designer.cs",
  "*.g.cs",

  // --- Elixir ----------------------------------------------------------
  "mix.lock",

  // --- Dart / Flutter ----------------------------------------------------
  "pubspec.lock",
  "*.g.dart",
  "*.freezed.dart",

  // --- Terraform -----------------------------------------------------
  ".terraform.lock.hcl",

  // --- Nix ---------------------------------------------------------------
  "flake.lock",

  // --- Protobuf / gRPC (cross-language codegen output) ----------------
  "*.pb.cc",
  "*.pb.h",
  "*_pb.js",
  "*_pb.ts",
  "*.pb.swift",

  // --- GraphQL / codegen (*.generated.ts etc. are already covered by
  // "*.generated.*" above; __generated__ dirs are their own shape) -----
  "__generated__/**",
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

/**
 * `"dir/**"` or `"a/b/**"` — matches any path containing those segments
 * consecutively, with at least one further segment after them.
 */
const matchesDirPattern = (path: string, pattern: string): boolean => {
  const dirSegments = pattern.slice(0, -"/**".length).split("/");
  const pathSegments = path.split("/");
  for (
    let start = 0;
    start + dirSegments.length < pathSegments.length; // must leave room for >=1 trailing segment
    start++
  ) {
    let matched = true;
    for (let i = 0; i < dirSegments.length; i++) {
      if (pathSegments[start + i] !== dirSegments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

/**
 * `"db/schema.rb"` — a specific multi-segment relative path, matched
 * against the path's *trailing* segments (at any depth from the repo
 * root), with no wildcarding within a segment.
 */
const matchesPathSuffixPattern = (path: string, pattern: string): boolean => {
  const patternSegments = pattern.split("/");
  const pathSegments = path.split("/");
  if (pathSegments.length < patternSegments.length) return false;
  const offset = pathSegments.length - patternSegments.length;
  return patternSegments.every((segment, i) => pathSegments[offset + i] === segment);
};

const matchesOne = (path: string, pattern: string): boolean => {
  if (pattern.endsWith("/**")) return matchesDirPattern(path, pattern);
  if (pattern.includes("/")) return matchesPathSuffixPattern(path, pattern);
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
