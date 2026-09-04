import { execFileSync, spawnSync } from "node:child_process";

import { ABSENT_BLOB } from "./state.ts";
import type { DiffFile, DiffHunk, FileStatus } from "@purr/api-types";

const MAX_BUFFER = 64 * 1024 * 1024;

/** Minimal shape of a PR needed to fetch and diff it. */
export interface PullRequestRef {
  number: number;
  baseRefName: string;
  commits: { oid: string }[];
}

/** The shas to diff between, for a fetched PR. */
export interface PullRequestRange {
  head: string;
  base: string;
}

/** Metadata for a single commit. */
export interface CommitMeta {
  oid: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  /** Everything past the subject line (GitHub's "commit body") — empty when there is none. */
  body: string;
}

/** One file touched by a commit or range, with rename tracking. */
export interface FileChange {
  status: FileStatus;
  oldPath: string;
  path: string;
}

/** Blob shas for a set of paths at one revision, keyed by path. */
export type BlobMap = Record<string, string>;

/** Options for producing raw unified diff text. */
export interface RawDiffOptions {
  base: string;
  head: string;
  commit?: string;
  /**
   * A contiguous commit range (inclusive): diffs `from^..to`, or `from..to`
   * when `exclusiveFrom` is set (the `since:<oid>` scope — see `src/range.ts`).
   * Wins over `commit`.
   */
  range?: { from: string; to: string; exclusiveFrom?: boolean };
  path?: string;
  context?: number;
  dir?: string;
  /** Runs `git diff -w`, dropping whitespace-only changes from the output. */
  ignoreWhitespace?: boolean;
}

/**
 * Every exported function takes an optional repo `dir` and runs `git -C dir`,
 * so a session can point at any clone — the cwd, a saved path, or the bare
 * auto-clone cache — without changing the process working directory.
 */
const inDir = (dir: string | undefined, args: string[]): string[] =>
  dir ? ["-C", dir, ...args] : args;

export const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: MAX_BUFFER }).trim();

export const gitOrNull = (...args: string[]): string | null => {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: MAX_BUFFER });
  return result.status === 0 ? result.stdout : null;
};

export const insideRepo = (): boolean => gitOrNull("rev-parse", "--git-dir") !== null;

/** The `owner/repo` a clone's `origin` points at, or null if unreadable. */
export const remoteRepoOf = (dir: string): string | null => {
  const url = gitOrNull(...inDir(dir, ["remote", "get-url", "origin"]))?.trim();
  if (!url) return null;
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
};

/** Fetches the PR head and its base branch, returning the shas to diff between. */
export const fetchPullRequest = (
  { number, baseRefName, commits }: PullRequestRef,
  dir?: string,
): PullRequestRange => {
  git(...inDir(dir, ["fetch", "--quiet", "origin", `pull/${number}/head`]));
  const head = git(...inDir(dir, ["rev-parse", "FETCH_HEAD"]));
  const [firstCommit] = commits;
  if (!firstCommit) throw new Error(`pull request #${number} has no commits`);
  const firstParent = `${firstCommit.oid}^`;
  const baseFetched =
    gitOrNull(...inDir(dir, ["fetch", "--quiet", "origin", baseRefName])) !== null;
  const mergeBase = baseFetched
    ? gitOrNull(...inDir(dir, ["merge-base", "FETCH_HEAD", head]))
    : null;
  return { head, base: mergeBase?.trim() || git(...inDir(dir, ["rev-parse", firstParent])) };
};

/**
 * The best common ancestor of two revs, or null when either is unknown
 * locally (the force-push case: the reviewed commit's object may be gone) or
 * they share no history at all.
 */
export const mergeBaseOf = (a: string, b: string, dir?: string): string | null =>
  gitOrNull(...inDir(dir, ["merge-base", a, b]))?.trim() || null;

/** `git rev-parse --short` for a rev, or null when the rev is unknown locally. */
export const shortOid = (rev: string, dir?: string): string | null =>
  gitOrNull(...inDir(dir, ["rev-parse", "--short", rev]))?.trim() || null;

export const blobAt = (rev: string, path: string, dir?: string): string =>
  gitOrNull(...inDir(dir, ["rev-parse", `${rev}:${path}`]))?.trim() ?? ABSENT_BLOB;

/**
 * Blob shas for many paths at one revision. One `cat-file --batch-check` beats a
 * `rev-parse` per file — a 50-commit PR would otherwise spawn hundreds of gits.
 * Missing paths (deleted at this revision) come back as ABSENT_BLOB.
 */
export const blobsAt = (rev: string, paths: string[], dir?: string): BlobMap => {
  if (paths.length === 0) return {};
  const result = spawnSync("git", inDir(dir, ["cat-file", "--batch-check=%(objectname)"]), {
    encoding: "utf8",
    input: `${paths.map((path) => `${rev}:${path}`).join("\n")}\n`,
    maxBuffer: MAX_BUFFER,
  });
  const lines = (result.stdout ?? "").split("\n").filter(Boolean);
  return Object.fromEntries(
    paths.map((path, index) => {
      const line = lines[index] ?? "";
      return [path, /^[0-9a-f]{40}$/.test(line) ? line : ABSENT_BLOB];
    }),
  );
};

// Fields are joined with \x1f (a byte that never appears in commit metadata)
// rather than newlines, since the body (%b) can itself span multiple lines —
// a newline-joined format would make the body unrecoverable by splitting.
const COMMIT_META_FORMAT = "%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b";

export const commitMeta = (sha: string, dir?: string): CommitMeta => {
  const [oid, short, author, date, subject, body] = git(
    ...inDir(dir, ["show", "--no-patch", `--format=${COMMIT_META_FORMAT}`, sha]),
  ).split("\x1f");
  if (oid === undefined || short === undefined || author === undefined || date === undefined) {
    throw new Error(`malformed git show output for ${sha}`);
  }
  return { oid, short, author, date, subject: subject ?? "", body: (body ?? "").trim() };
};

const STATUS_NAMES: Record<string, FileStatus> = {
  A: "added",
  M: "modified",
  D: "removed",
  R: "renamed",
  C: "copied",
};

/**
 * `--name-status -z` emits `CODE\0path\0` per entry, and `R100\0old\0new\0` for
 * renames, so the token stream has to be walked with a cursor rather than mapped.
 */
const parseNameStatus = (raw: string): FileChange[] => {
  const tokens = raw.split("\0").filter((token) => token !== "");
  const files: FileChange[] = [];
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index];
    const code = entry?.[0];
    if (code === undefined) throw new Error("malformed git name-status output");
    const isRename = code === "R" || code === "C";
    const oldPath = tokens[index + 1];
    const path = isRename ? tokens[index + 2] : oldPath;
    if (oldPath === undefined || path === undefined) {
      throw new Error("malformed git name-status output");
    }
    files.push({ status: STATUS_NAMES[code] ?? "modified", oldPath, path });
    index += isRename ? 3 : 2;
  }
  return files;
};

/** Files touched by a single commit, with rename tracking. */
export const filesInCommit = (sha: string, dir?: string): FileChange[] =>
  parseNameStatus(git(...inDir(dir, ["show", "--format=", "--name-status", "-z", "-M", sha])));

/** Files in the cumulative base..head range. */
export const filesInRange = (base: string, head: string, dir?: string): FileChange[] =>
  parseNameStatus(git(...inDir(dir, ["diff", "--name-status", "-z", "-M", base, head])));

/** One file's line-level churn, from `git diff --numstat`. */
export interface FileNumstat {
  path: string;
  additions: number;
  deletions: number;
}

/**
 * `--numstat -z` emits `add\tdel\tpath\0` per file, except a rename, which
 * emits `add\tdel\t\0oldPath\0newPath\0` — the path field is left empty and
 * the two paths follow as their own NUL-terminated tokens instead. Binary
 * files report `-\t-\tpath`, counted here as zero (no line-level number to
 * show).
 */
const parseNumstat = (raw: string): FileNumstat[] => {
  const tokens = raw.split("\0").filter((token) => token !== "");
  const files: FileNumstat[] = [];
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index];
    if (entry === undefined) break;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(entry);
    if (!match) throw new Error("malformed git numstat output");
    const additions = match[1] === "-" ? 0 : Number(match[1]);
    const deletions = match[2] === "-" ? 0 : Number(match[2]);
    const inlinePath = match[3] ?? "";
    if (inlinePath === "") {
      const path = tokens[index + 2];
      if (path === undefined) throw new Error("malformed git numstat rename output");
      files.push({ path, additions, deletions });
      index += 3;
    } else {
      files.push({ path: inlinePath, additions, deletions });
      index += 1;
    }
  }
  return files;
};

/** Per-file line churn for the cumulative base..head range. */
export const numstatInRange = (base: string, head: string, dir?: string): FileNumstat[] =>
  parseNumstat(git(...inDir(dir, ["diff", "--numstat", "-z", "-M", base, head])));

/**
 * `git check-attr`'s value for a boolean attribute: `set` (bare attribute
 * name, e.g. `linguist-generated`) or `unset` (`-linguist-generated`) are the
 * documented boolean spellings; `true`/`false` are what an explicit
 * `attr=true`/`attr=false` value reports instead. Anything else —
 * `unspecified`, or an explicitly empty `attr=` value — is unknown.
 */
const attrBoolean = (value: string | undefined): boolean | undefined => {
  if (value === "set" || value === "true") return true;
  if (value === "unset" || value === "false") return false;
  return undefined;
};

/**
 * The `linguist-generated` attribute for each of `paths`, resolved against
 * `.gitattributes` as it exists at `rev` (`--source` reads the attribute
 * files from that tree rather than the worktree, so this works against a
 * bare clone too). `true`/`false` when the attribute is set explicitly;
 * `undefined` when unspecified, leaving it to the built-in pattern fallback.
 */
export const checkAttrGenerated = (
  rev: string,
  paths: string[],
  dir?: string,
): Record<string, boolean | undefined> => {
  if (paths.length === 0) return {};
  const result = spawnSync(
    "git",
    inDir(dir, ["check-attr", "--stdin", "-z", "--source", rev, "linguist-generated"]),
    { encoding: "utf8", input: paths.map((path) => `${path}\0`).join(""), maxBuffer: MAX_BUFFER },
  );
  // Only the trailing empty token (from the final `\0`) is structural; an
  // interior empty token is a legitimate empty attribute *value* (`attr=`)
  // and must be kept, or every triplet after it shifts by one.
  const tokens = (result.stdout ?? "").split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();
  const values: Record<string, boolean | undefined> = {};
  // Each path emits exactly 3 tokens (path, attribute name, value) since
  // only one attribute was requested.
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    const path = tokens[index];
    if (path === undefined) continue;
    values[path] = attrBoolean(tokens[index + 2]);
  }
  return values;
};

/**
 * Raw unified diff text. `commit` diffs a single commit against its parent;
 * `range` diffs a contiguous commit span (`from^..to`); omit both for the
 * cumulative range.
 */
export const rawDiff = ({
  base,
  head,
  commit,
  range,
  path,
  context = 3,
  dir,
  ignoreWhitespace,
}: RawDiffOptions): string => {
  const span = range
    ? [range.exclusiveFrom ? range.from : `${range.from}^`, range.to]
    : commit
      ? [`${commit}^`, commit]
      : [base, head];
  const args = ["diff", `--unified=${context}`, "-M", "--no-color"];
  if (ignoreWhitespace) args.push("-w");
  args.push(...span);
  if (path) args.push("--", path);
  return gitOrNull(...inDir(dir, args)) ?? "";
};

export const fileContentAt = (rev: string, path: string, dir?: string): string =>
  gitOrNull(...inDir(dir, ["show", `${rev}:${path}`])) ?? "";

/** The raw result of a `grepAtRev` call — the caller decides how to read the exit code. */
export interface GrepResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Thrown when `git grep` itself couldn't be run or was killed — never for "no matches". */
export class GrepSpawnError extends Error {}

/**
 * `git grep` at a rev — works against a bare clone too, since a rev-scoped
 * grep reads tree objects rather than the working tree. `-z --null` makes
 * every record `<rev>:<path>\0<line>\0<text>`, so the caller can split on the
 * rev-prefixed colon without any ambiguity from colons inside a path.
 * Exit 1 means "no matches" (not failure); the caller distinguishes that from
 * a genuine error (e.g. an invalid `-E` pattern, exit 128).
 *
 * `spawnSync` reports two OTHER failure shapes that are neither: `error` set
 * (the process never ran at all — missing binary, EACCES) and `signal` set
 * with `status` null (killed — most likely `SIGTERM` from exceeding
 * `maxBuffer`, i.e. an enormous match set). Naively defaulting a null status
 * to 1 would silently report these as "no matches", which is worse than
 * throwing — a search that quietly finds nothing is indistinguishable from a
 * search that's actually broken. Both throw `GrepSpawnError` instead.
 */
export const grepAtRev = (
  rev: string,
  pattern: string,
  { regex = false, dir }: { regex?: boolean; dir?: string } = {},
): GrepResult => {
  const args = inDir(dir, [
    "grep",
    "-n",
    "-i",
    "-z",
    "--null",
    regex ? "-E" : "-F",
    "-e",
    pattern,
    rev,
  ]);
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: MAX_BUFFER });
  if (result.error) {
    throw new GrepSpawnError(`git grep failed to run: ${result.error.message}`);
  }
  if (result.signal !== null) {
    throw new GrepSpawnError(
      `git grep was killed by signal ${result.signal} (its output may have exceeded the ${MAX_BUFFER}-byte cap)`,
    );
  }
  // Defensive only: with `error` and `signal` both ruled out above, `status`
  // should always be a real exit code here.
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses unified diff text into files and hunks with both line numbers resolved,
 * which is what the split view and the comment anchors need.
 */
type DiffFileDraft = Omit<DiffFile, "displayPath" | "additions" | "deletions">;

export const parseDiff = (text: string): DiffFile[] => {
  const files: DiffFileDraft[] = [];
  let file: DiffFileDraft | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = { oldPath: null, path: null, status: "modified", binary: false, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;

    if (line.startsWith("--- ")) {
      const target = line.slice(4);
      file.oldPath = target === "/dev/null" ? null : target.replace(/^a\//, "");
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4);
      file.path = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("new file mode")) {
      file.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.status = "removed";
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = line.slice("rename to ".length);
      continue;
    }
    if (line.startsWith("Binary files")) {
      file.binary = true;
      continue;
    }

    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = { header: (header[5] ?? "").trim(), oldStart: oldLine, newStart: newLine, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    if (line.startsWith("+")) {
      hunk.lines.push({ type: "add", oldNumber: null, newNumber: newLine++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      hunk.lines.push({ type: "del", oldNumber: oldLine++, newNumber: null, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      hunk.lines.push({
        type: "context",
        oldNumber: oldLine++,
        newNumber: newLine++,
        text: line.slice(1),
      });
    } else if (line.startsWith("\\")) {
      hunk.lines.push({ type: "meta", oldNumber: null, newNumber: null, text: line.slice(2) });
    }
  }

  return files.map((entry) => ({
    ...entry,
    displayPath: entry.path ?? entry.oldPath,
    additions: entry.hunks.reduce(
      (sum, h) => sum + h.lines.filter((l) => l.type === "add").length,
      0,
    ),
    deletions: entry.hunks.reduce(
      (sum, h) => sum + h.lines.filter((l) => l.type === "del").length,
      0,
    ),
  }));
};
