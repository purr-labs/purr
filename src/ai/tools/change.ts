// The model's view of what a change does: the files it touches, and the diff of one of them. Read
// from the same two revisions as the rest (`repo.ts`), with every answer bounded.
import type { DiffHunk, DiffLine, FileStatus } from "@purr/api-types";
import { z } from "zod";

import {
  churnInRange,
  OutputTooLongError,
  parseDiff,
  rawDiffWithin,
  type FileChange,
  type FileChurn,
} from "../../git.ts";
import {
  directoryPath,
  filePath,
  fit,
  LINE_CUT,
  lineBytes,
  MAX_LINE_CHARS,
  type RepoSides,
} from "./repo.ts";
import { answered, defineTool, refused, type Tool } from "./tool.ts";

const MAX_FILES = 1000;
/** The longest diff of one file read; past it, the file is better read on both sides. */
const MAX_DIFF_BYTES = 5 * 1024 * 1024;

/** The files the change touches. */
export const filesOf = (repo: RepoSides, signal: AbortSignal) =>
  churnInRange(repo.before, repo.after, { dir: repo.dir, signal });

/**
 * What the change does to one of its files; null when that is too long to read, or cannot be told
 * from what it does to others.
 */
export const diffOf = async (
  { dir, before: base, after: head }: RepoSides,
  { path, oldPath }: Pick<FileChange, "path" | "oldPath">,
  signal: AbortSignal,
): Promise<{ binary: boolean; hunks: DiffHunk[] } | null> => {
  const isRename = oldPath !== path;
  const paths = isRename ? [oldPath, path] : [path];
  let raw;
  try {
    // Git takes a path for a directory's too. A file that has it on one side only must not be
    // paired with one of that directory: seen among all files, it was not.
    const asked = { base, head, paths, renames: isRename };
    raw = await rawDiffWithin(asked, MAX_DIFF_BYTES, { dir, signal });
  } catch (error) {
    if (error instanceof OutputTooLongError) return null;
    throw error;
  }
  const files = parseDiff(raw).filter(
    (file) => file.displayPath === path && (file.oldPath ?? path) === oldPath,
  );
  if (files.length === 0) return null;
  return {
    binary: files.some(({ binary }) => binary),
    hunks: files.flatMap(({ hunks }) => hunks),
  };
};

const SIGNS = { add: "+", del: "-", context: " ", meta: "\\" };

/** A line of a diff for the model: removed ones have their old number, all others their new one. */
export const diffLineText = ({ type, oldNumber, newNumber, text }: DiffLine): string => {
  const shown = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}${LINE_CUT}` : text;
  return `${SIGNS[type]}${String(newNumber ?? oldNumber ?? "")}\t${shown}`;
};

/** Where a hunk is on both sides, as git heads it. */
const rangeOf = ({ oldStart, newStart, lines }: DiffHunk): string => {
  const count = (other: "add" | "del"): string =>
    String(lines.filter(({ type }) => type !== other && type !== "meta").length);
  return `@@ -${String(oldStart)},${count("add")} +${String(newStart)},${count("del")} @@`;
};

const KINDS: Record<FileStatus, string> = {
  added: "A",
  modified: "M",
  removed: "D",
  renamed: "R",
  copied: "C",
};

/** A file of a change in a line; `lines` is null for a binary. */
export const fileLine = ({ status, path, oldPath, lines }: FileChurn): string => {
  const size = lines ? `+${String(lines.additions)} -${String(lines.deletions)}` : "binary";
  return `${KINDS[status]} ${size} ${oldPath === path ? path : `${oldPath} → ${path}`}`;
};

const changedFiles = (repo: RepoSides): Tool =>
  defineTool({
    name: "changed_files",
    description:
      `List the files the change touches, each with its kind (A added, M modified, D removed, ` +
      `R renamed) and how many lines it adds and removes. ` +
      `Answers up to ${String(MAX_FILES)} files; use under for those of one directory, or from for the next ones.`,
    input: z.strictObject({
      under: directoryPath
        .optional()
        .describe("Only the files in this directory, from the repository's root."),
      from: z.int().min(1).optional().describe("The first file to list, from 1."),
    }),
    label: ({ under = "" }) => under,
    run: async ({ under = "", from = 1 }, signal, most) => {
      const isUnder = (path: string): boolean =>
        under === "" || path === under || path.startsWith(`${under}/`);
      const files = (await filesOf(repo, signal)).filter(
        ({ path, oldPath }) => isUnder(path) || isUnder(oldPath),
      );
      if (files.length === 0) {
        return answered(`The change changes nothing${under === "" ? "" : ` under ${under}`}.`);
      }
      if (from > files.length) return answered(`[The list ends before file ${String(from)}.]`);
      const start = from - 1;
      const shown = fit(files.slice(start, start + MAX_FILES).map(fileLine), most);
      const next = from + shown.length;
      const more = files.length - next + 1;
      if (more > 0) {
        shown.push(
          `[${String(more)} more files. Go on with the same input and from: ${String(next)}, ` +
            "or use under to list one directory.]",
        );
      }
      return answered(shown.join("\n"));
    },
  });

const readDiff = (repo: RepoSides): Tool =>
  defineTool({
    name: "read_diff",
    description:
      `Read what the change does to one file, as a diff: - before a line it removed, with its old ` +
      `number, + before one it added, and those around them, with their new number. ` +
      `A long diff is answered in parts; use from for the next.`,
    input: z.strictObject({
      path: filePath.describe("The file's path from the repository's root, new or old."),
      from: z.int().min(1).optional().describe("The first line of the diff to show, from 1."),
    }),
    label: ({ path }) => path,
    run: async ({ path, from = 1 }, signal, most) => {
      const files = await filesOf(repo, signal);
      const file =
        files.find((one) => one.path === path) ?? files.find((one) => one.oldPath === path);
      if (file === undefined) return answered(`The change does not touch ${path}.`);
      const diff = await diffOf(repo, file, signal);
      if (diff === null) {
        return refused(
          `The diff of ${path} is too long, or not to be told from those of other files. ` +
            "Use read_file on both sides instead.",
        );
      }
      const notes =
        file.oldPath === file.path ? [] : [`[The change renames ${file.oldPath} to ${file.path}.]`];
      if (diff.binary) return answered([...notes, "[It is a binary file.]"].join("\n"));
      const lines = diff.hunks.flatMap((hunk) => [rangeOf(hunk), ...hunk.lines.map(diffLineText)]);
      if (lines.length === 0) return answered([...notes, "[It changes no line of it.]"].join("\n"));
      if (from > lines.length) return answered(`[The diff ends before line ${String(from)}.]`);
      const head = from === 1 ? notes : [];
      const shown = fit(lines.slice(from - 1), most, lineBytes(head.join("\n")));
      const next = from + shown.length;
      if (next <= lines.length) shown.push(`[More follows. Read on with from: ${String(next)}.]`);
      return answered([...head, ...shown].join("\n"));
    },
  });

/** The tools that show what the change between `repo`'s two sides does. */
export const changeTools = (repo: RepoSides): Tool[] => [changedFiles(repo), readDiff(repo)];
