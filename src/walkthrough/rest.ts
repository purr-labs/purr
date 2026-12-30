// The rest: the files of a change that purr itself knows are mechanical, each by one rule that a
// reader is told. Nothing a model says puts a file here, and nothing the change says either: names
// and git attributes are read as they were before it. In doubt a file is not one of these.
import * as git from "../git.ts";
import { matchesBuiltinPattern } from "../generated.ts";
import type { DiffFileInput } from "../marks.ts";
import { isLineless } from "../records.ts";
import { ABSENT_BLOB } from "../state.ts";
import { policyFor } from "../whitespace.ts";

/** The rules, in the order they are tried, which is also the order they are shown in. */
const REST_KINDS = [
  "lockfile",
  "generated-name",
  "generated-attribute",
  "vendored",
  "whitespace",
  "renamed",
] as const;

export type RestKind = (typeof REST_KINDS)[number];

export interface RestRow {
  kind: RestKind;
  /** As `DiffFile.displayPath`, in the order of the diff. */
  paths: string[];
}

export const REST_WORDS: Readonly<Record<RestKind, { title: string; rule: string }>> = {
  lockfile: { title: "Lockfiles", rule: "Package managers write files with these names." },
  "generated-name": {
    title: "Generated files",
    rule: "Generators give files names like these.",
  },
  "generated-attribute": {
    title: "Files marked as generated",
    rule: ".gitattributes called them generated before this change.",
  },
  vendored: {
    title: "Not written here",
    rule: "They are in vendor/ or dist/. New versions can still change what the program does.",
  },
  whitespace: {
    title: "Only whitespace changed",
    rule: "Every line has the same words as before.",
  },
  renamed: { title: "Only renamed", rule: "They have another path, and nothing else changed." },
};

/** In the shapes of `matchesBuiltinPattern`. */
const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "Cargo.lock",
  "go.sum",
  "go.work.sum",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "pdm.lock",
  "Gemfile.lock",
  "composer.lock",
  "gradle.lockfile",
  "Package.resolved",
  "Podfile.lock",
  "Cartfile.resolved",
  "packages.lock.json",
  "mix.lock",
  "pubspec.lock",
  ".terraform.lock.hcl",
  "flake.lock",
];

const GENERATED_NAMES = [
  "*.min.js",
  "*.min.css",
  "*.js.map",
  "*.css.map",
  "*.generated.*",
  "*.pb.go",
  "*_generated.go",
  "zz_generated*.go",
  "*.gen.go",
  "*_pb2.py",
  "*_pb2_grpc.py",
  "*.pb.cc",
  "*.pb.h",
  "*_pb.js",
  "*_pb.ts",
  "*.pb.swift",
  "*.Designer.cs",
  "*.g.cs",
  "*.g.dart",
  "*.freezed.dart",
  "__generated__/**",
];

/** Not `build/`, which often has scripts written by hand. */
const VENDORED = ["vendor/**", "dist/**"];

/** What a test asserts, whoever wrote it down: tests are read. */
const SNAPSHOTS = ["__snapshots__/**", "*.snap"];

/** Whether `file` is of `patterns` under each name it has: moved in, it was something else. */
const isNamed = ({ oldPath, path }: DiffFileInput, patterns: readonly string[]): boolean =>
  [oldPath, path].every((name) => name === null || matchesBuiltinPattern(name, patterns));

/** `text` cut at what git calls whitespace. */
const wordsOf = (text: string): string =>
  text
    .split(/[ \t\r\n]+/)
    .filter((word) => word !== "")
    .join(" ");

/**
 * Whether each line has the same words as before, and nothing else about the file changed. Words,
 * since a space between two of them can matter: `"a b"` is not `"ab"`.
 */
const isWhitespaceOnly = (file: DiffFileInput): boolean =>
  file.status === "modified" &&
  file.oldMode === file.newMode &&
  file.hunks.length > 0 &&
  policyFor(file) === "all" &&
  file.hunks.every(({ lines }) => {
    // U+FFFD also stands for bytes that are no text, so two lines with it can differ.
    if (lines.some(({ type, text }) => type !== "context" && text.includes("\uFFFD"))) return false;
    const sideWithout = (type: "add" | "del"): string[] =>
      lines.flatMap((line) =>
        line.type === type || line.type === "meta" ? [] : [wordsOf(line.text)],
      );
    const [before, after] = [sideWithout("add"), sideWithout("del")];
    return before.length === after.length && before.every((line, index) => line === after[index]);
  });

const isOnlyRenamed = (file: DiffFileInput): boolean =>
  file.status === "renamed" &&
  isLineless(file) &&
  file.oldBlob !== ABSENT_BLOB &&
  file.oldBlob === file.blob &&
  file.oldMode === file.newMode;

/** `isGenerated` is what `.gitattributes` said of the file before the change, if anything. */
const kindOf = (file: DiffFileInput, isGenerated: boolean | undefined): RestKind | null => {
  const isSnapshot = [file.oldPath, file.path].some(
    (name) => name !== null && matchesBuiltinPattern(name, SNAPSHOTS),
  );
  if (isSnapshot) return null;
  if (isGenerated !== false) {
    if (isNamed(file, LOCKFILES)) return "lockfile";
    if (isNamed(file, GENERATED_NAMES)) return "generated-name";
    if (isGenerated) return "generated-attribute";
  }
  if (isNamed(file, VENDORED)) return "vendored";
  if (isWhitespaceOnly(file)) return "whitespace";
  return isOnlyRenamed(file) ? "renamed" : null;
};

/**
 * The rows of The rest for `files`, those of `scopeDiffLoad` with whitespace shown. Attributes are
 * read at the base of the whole change, also for the view of one commit: the commit before it is
 * the author's too. With a `base` of null, which is one that is not known, none are read.
 */
export const restOf = async (
  { base, dir }: { base: string | null; dir: string },
  files: readonly DiffFileInput[],
): Promise<RestRow[]> => {
  const nameBefore = ({ oldPath, path }: DiffFileInput): string => oldPath ?? path ?? "";
  const generated =
    base === null ? null : await git.checkAttrGenerated(base, files.map(nameBefore), dir);
  const byKind = Map.groupBy(files, (file) => kindOf(file, generated?.[nameBefore(file)]));
  return REST_KINDS.flatMap((kind) => {
    const paths = new Set(byKind.get(kind)?.map(({ displayPath }) => displayPath ?? ""));
    return paths.size === 0 ? [] : [{ kind, paths: [...paths] }];
  });
};
