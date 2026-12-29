// The model's read-only view of a change: the files of its two revisions, read from git objects.
// There is no checkout, and the repository and revisions are fixed here, never taken from the
// model. Every answer is bounded and says when it was cut.
import { z } from "zod";

import {
  BlobRangeTooLargeError,
  GitError,
  GrepError,
  grepRecordsAtRev,
  listDirectory,
  readBlobRange,
  requireObject,
  requireTreeOf,
  treeEntryAt,
} from "../../git.ts";
import { answered, defineTool, refused, type Tool } from "./tool.ts";

/** The clone and the two revisions (each a commit or a tree) the tools read. */
export interface RepoSides {
  dir: string;
  before: string;
  after: string;
  /** Whether `before` is where the whole change starts, and not a commit of it. */
  isWhole?: boolean;
}

/** The most lines one `read_file` answers. */
const MAX_READ_LINES = 2000;
/** The most characters of one line `read_file` answers. */
export const MAX_LINE_CHARS = 2000;
/** The most lines one `grep` answers, those around matches included. */
const MAX_GREP_LINES = 500;
/** The most lines `grep` shows on each side of a match. */
const MAX_AROUND = 50;
/** The most bytes of one line `grep` answers. */
const MAX_GREP_LINE_BYTES = 500;
const MAX_ENTRIES = 1000;

/** The longest path and search text taken from the model. */
const MAX_PATH_CHARS = 4096;
const MAX_PATTERN_CHARS = 1000;

export const LINE_CUT = "[line cut]";

const side = z
  .enum(["before", "after"])
  .describe("The version to read: before the change, or after it.");

/** A path from the repository's root, as git prints it; `""` is the root. */
export const directoryPath = z
  .string()
  .max(MAX_PATH_CHARS)
  .transform((raw, context) => {
    const path = raw.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
    if (!raw.startsWith("/") && (path === "" || path === ".")) return "";
    const wrong =
      raw.startsWith("/") ||
      raw.includes("\0") ||
      path.split("/").some((name) => name === "" || name === "." || name === "..");
    if (!wrong) return path;
    context.addIssue({
      code: "custom",
      message: "Give a path from the repository's root, without . or .. in it.",
    });
    return z.NEVER;
  });

const linesAround = z.int().min(0).max(MAX_AROUND).optional();

export const filePath = directoryPath.refine((path) => path !== "", "Give a file's path.");

/** Kept free in every answer for what it says of itself, such as where to read on. */
const NOTICE_BYTES = 200;

/** Whether `size` bytes leave room for that in an answer of `most`. */
export const hasRoom = (size: number, most: number): boolean => size + NOTICE_BYTES <= most;

/** The bytes `text` takes as a line of an answer. */
export const lineBytes = (text: string): number => Buffer.byteLength(text) + 1;

/**
 * `lines` for an answer of `most` bytes, `taken` of which go to something else. Never none of
 * them, so that reading on always gets further.
 */
export const fit = (lines: readonly string[], most: number, taken = 0): string[] => {
  let size = taken;
  const end = lines.findIndex((line) => !hasRoom((size += lineBytes(line)), most));
  return end === -1 ? [...lines] : lines.slice(0, Math.max(1, end));
};

export const readFile = (repo: RepoSides): Tool =>
  defineTool({
    name: "read_file",
    description:
      `Read a file of the repository, each line after its number and a tab. ` +
      `Answers up to ${String(MAX_READ_LINES)} lines; use from and to for another part.`,
    input: z.strictObject({
      side,
      path: filePath.describe("The file's path from the repository's root."),
      from: z.int().min(1).optional().describe("The first line, from 1."),
      to: z.int().min(1).optional().describe("The last line, included."),
    }),
    label: ({ path, from, to }) => {
      if (from === undefined && to === undefined) return path;
      return `${path}:${String(from ?? 1)}-${to === undefined ? "" : String(to)}`;
    },
    run: async ({ side: at, path, from = 1, to = Number.MAX_SAFE_INTEGER }, signal, most) => {
      if (to < from) return refused("`to` is before `from`.");
      const rev = repo[at];
      const options = { dir: repo.dir, signal };
      const entry = await treeEntryAt(rev, path, options);
      if (entry === null) return refused(`No file ${path} on the ${at} side.`);
      if (entry.kind === "directory") return refused(`${path} is a directory. Use list_dir.`);
      if (entry.kind === "submodule") return refused(`${path} is a submodule, not a file.`);
      let read;
      try {
        read = await readBlobRange(entry.oid, from, Math.min(to, from + MAX_READ_LINES - 1), {
          ...options,
          noFetch: true,
        });
      } catch (error) {
        if (error instanceof BlobRangeTooLargeError) {
          return refused(`These lines of ${path} are too long to read.`);
        }
        if (error instanceof GitError) await requireObject(entry.oid, options);
        throw error;
      }
      const { lines, more } = read;
      if (lines.some((line) => line.includes("\0"))) return refused(`${path} is a binary file.`);
      if (lines.length === 0) {
        return answered(
          from === 1 ? "[The file is empty.]" : `[The file ends before line ${String(from)}.]`,
        );
      }
      const shown = fit(
        lines.map((line, index) => {
          const text =
            line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}${LINE_CUT}` : line;
          return `${String(from + index)}\t${text}`;
        }),
        most,
      );
      if (more || shown.length < lines.length) {
        shown.push(`[More lines follow. Read on from line ${String(from + shown.length)}.]`);
      }
      return answered(shown.join("\n"));
    },
  });

const grep = (repo: RepoSides): Tool =>
  defineTool({
    name: "grep",
    description:
      `Find the lines of the repository's text files that contain a string, as path:line:text. ` +
      `The string is matched as it is, not as a regular expression. ` +
      `linesBefore and linesAfter show the lines around each match, with -- between groups. ` +
      `Answers up to ${String(MAX_GREP_LINES)} lines.`,
    input: z.strictObject({
      side,
      pattern: z
        .string()
        .min(1)
        .max(MAX_PATTERN_CHARS)
        // Not a `regex`: it would reach the provider in the tool's schema, and not all take \0.
        .refine((text) => !/[\n\0]/.test(text), "Search for one line of text.")
        .describe("The text to find, on one line."),
      paths: z
        .array(filePath)
        .max(50)
        .optional()
        .describe("Search only these files and directories."),
      ignoreCase: z.boolean().optional().describe("Match upper and lower case alike."),
      linesBefore: linesAround.describe("Lines to show before each match, like grep -B."),
      linesAfter: linesAround.describe("Lines to show after each match, like grep -A."),
    }),
    label: ({ pattern }) => pattern,
    run: async (input, signal, most) => {
      const { side: at, pattern, paths, ignoreCase = false } = input;
      const { linesBefore = 0, linesAfter = 0 } = input;
      const rev = repo[at];
      const lines: string[] = [];
      let lastPath = "";
      let lastLine = 0;
      let more = false;
      try {
        const found = grepRecordsAtRev(rev, ["-e", pattern], {
          dir: repo.dir,
          ignoreCase,
          linesBefore,
          linesAfter,
          maxTextBytes: MAX_GREP_LINE_BYTES,
          requireAll: true,
          signal,
          ...(paths ? { paths } : {}),
        });
        for await (const { path, line, text, cut } of found) {
          const follows = path === lastPath && line === lastLine + 1;
          const apart = linesBefore + linesAfter > 0 && lines.length > 0 && !follows;
          if (lines.length + (apart ? 2 : 1) > MAX_GREP_LINES) {
            more = true;
            break;
          }
          if (apart) lines.push("--");
          lastPath = path;
          lastLine = line;
          lines.push(`${path}:${String(line)}:${text}${cut ? LINE_CUT : ""}`);
        }
      } catch (error) {
        if (error instanceof GrepError) await requireTreeOf(rev, { dir: repo.dir, signal });
        throw error;
      }
      if (lines.length === 0) return answered("No matches.");
      const shown = fit(lines, most);
      if (more || shown.length < lines.length) {
        shown.push("[More results follow. Narrow the pattern or the paths.]");
      }
      return answered(shown.join("\n"));
    },
  });

const listDir = (repo: RepoSides): Tool =>
  defineTool({
    name: "list_dir",
    description:
      `List one directory of the repository; a name ending in / is a directory. ` +
      `Answers up to ${String(MAX_ENTRIES)} entries; use from for the next ones.`,
    input: z.strictObject({
      side,
      path: directoryPath
        .optional()
        .describe("The directory's path from the repository's root, which is the default."),
      from: z.int().min(1).optional().describe("The first entry to list, from 1."),
    }),
    label: ({ path = "" }) => path,
    run: async ({ side: at, path = "", from = 1 }, signal, most) => {
      const listed = await listDirectory(repo[at], path, {
        dir: repo.dir,
        maxEntries: MAX_ENTRIES,
        skip: from - 1,
        signal,
      });
      if (listed === null) return refused(`No directory ${path} on the ${at} side.`);
      if (listed.entries.length === 0) {
        return answered(
          from === 1
            ? "[The directory is empty.]"
            : `[The directory ends before entry ${String(from)}.]`,
        );
      }
      const shown = fit(
        listed.entries.map(({ name, kind }) => {
          if (kind === "directory") return `${name}/`;
          return kind === "file" ? name : `${name} (${kind})`;
        }),
        most,
      );
      if (listed.cut || shown.length < listed.entries.length) {
        shown.push(
          `[More entries follow. Go on with the same input and from: ${String(from + shown.length)}.]`,
        );
      }
      return answered(shown.join("\n"));
    },
  });

/** The tools that read `repo`, for one conversation. */
export const repoTools = (repo: RepoSides): Tool[] => [readFile(repo), grep(repo), listDir(repo)];
