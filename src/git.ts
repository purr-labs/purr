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

/** One `git blame --line-porcelain` line, resolved against the requested rev. */
export interface BlameLine {
  /** The line number in the file AS IT EXISTS AT the requested rev (porcelain's 3rd header field). */
  line: number;
  oid: string;
  /**
   * A 7-hex-char abbreviation. Blame's porcelain format has no `%h`-style
   * short-sha field (unlike `commitMeta`, which reads it straight off `git
   * show --format`), and spawning a `rev-parse --short` per blamed commit
   * would multiply this call's git spawns by however many distinct commits
   * touched the range. GitHub's own blame UI always shows a fixed 7 chars
   * regardless of a repo's `core.abbrev`, so slicing the full oid matches
   * a real precedent rather than inventing purr's own convention.
   */
  short: string;
  author: string;
  /** ISO 8601, reconstructed from the porcelain's `author-time` (epoch seconds) —
   * `author-tz` is intentionally dropped: every consumer (`relativeTime`/
   * `exactTime` in the web client) renders in the VIEWER's local zone, so the
   * commit's original offset never surfaces regardless. */
  authorTime: string;
  summary: string;
  /**
   * The path this line's blamed commit knew the file by, when that differs
   * from the path the caller requested — i.e. this line's history crosses a
   * rename between the blamed commit and the requested rev. `git blame`
   * (unlike `git log --follow`) has no rename-detection flag needed for this:
   * it walks each line's own history via its `previous <sha> <path>`
   * porcelain field regardless, so a plain `git blame <rev> -- <path>` already
   * follows the rename on its own.
   */
  previousPath?: string;
}

/**
 * Thrown when `git blame` itself fails (bad rev, binary file, path missing at
 * that rev) — mapped to a 400 by the server, since it's always caller input,
 * never a connectivity problem.
 */
export class BlameError extends Error {}

const BLAME_HEADER = /^([0-9a-f]{40}) (\d+) (\d+)(?: \d+)?$/;

/**
 * Parses `git blame --line-porcelain`'s output. Every metadata field
 * (author, summary, filename, …) repeats for EVERY line under
 * `--line-porcelain` (unlike plain `--porcelain`, which only emits a
 * commit's fields the first time it's seen) — so each line's record is
 * self-contained and this never needs to remember a previous line's commit.
 * A record is: one header line (`<40-hex-sha> <origLine> <finalLine>
 * [<groupSize>]`), then an unordered run of `key value` metadata lines (or
 * the bare `boundary` marker, with no value), terminated by the one line
 * that starts with a tab — the blamed source line itself, which this parser
 * consumes but discards (the caller already has the file's text via the
 * diff or file-content routes).
 */
export const parseBlamePorcelain = (raw: string, requestedPath: string): BlameLine[] => {
  const lines = raw.split("\n");
  const result: BlameLine[] = [];
  let index = 0;
  while (index < lines.length) {
    const headerLine = lines[index];
    if (headerLine === undefined || headerLine === "") {
      index++;
      continue;
    }
    const header = BLAME_HEADER.exec(headerLine);
    if (!header || !header[1] || !header[3]) {
      throw new Error(`malformed git blame porcelain header: ${headerLine}`);
    }
    const oid = header[1];
    const finalLine = Number(header[3]);
    index++;
    let author = "";
    let authorTimeEpoch: number | null = null;
    let summary = "";
    let filename = requestedPath;
    for (; index < lines.length; index++) {
      const line = lines[index];
      if (line === undefined || line.startsWith("\t")) {
        index++;
        break;
      }
      if (line.startsWith("author ")) author = line.slice("author ".length);
      else if (line.startsWith("author-time ")) {
        authorTimeEpoch = Number(line.slice("author-time ".length));
      } else if (line.startsWith("summary ")) summary = line.slice("summary ".length);
      else if (line.startsWith("filename ")) filename = line.slice("filename ".length);
      // author-mail, author-tz, committer*, previous, and boundary are all
      // read (to advance past them) but not surfaced — none of them has a
      // consumer today.
    }
    if (authorTimeEpoch === null || Number.isNaN(authorTimeEpoch)) {
      throw new Error(`malformed git blame porcelain record for ${oid}: missing author-time`);
    }
    result.push({
      line: finalLine,
      oid,
      short: oid.slice(0, 7),
      author,
      authorTime: new Date(authorTimeEpoch * 1000).toISOString(),
      summary,
      ...(filename !== requestedPath ? { previousPath: filename } : {}),
    });
  }
  return result;
};

/**
 * Blames `path` at `rev` over the inclusive 1-based line range `[from, to]`
 * — never the whole file eagerly (the caller, `review.blameFor`, bounds the
 * range further and caches the result). Works against a bare clone: `rev` is
 * always passed explicitly, never left to default to a worktree's HEAD.
 */
export const blameLines = (
  rev: string,
  path: string,
  from: number,
  to: number,
  dir?: string,
): BlameLine[] => {
  const result = spawnSync(
    "git",
    inDir(dir, ["blame", "--line-porcelain", "-L", `${from},${to}`, rev, "--", path]),
    { encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || "").trim();
    throw new BlameError(detail || `git blame failed for ${path} at ${rev} (lines ${from}-${to})`);
  }
  return parseBlamePorcelain(result.stdout ?? "", path);
};

/** One commit in a file's rename-aware history, from `git log --follow`. */
export interface HistoryEntry {
  oid: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  /** The path the file had at THIS commit — differs from the requested path
   * for commits before a later rename. */
  path: string;
  /** Set on the exact commit that performed the rename: the path it renamed FROM. */
  previousPath?: string;
}

/** Thrown when `git log --follow` itself fails (bad rev); mapped to a 400. */
export class HistoryError extends Error {}

// Fields are \x1f-joined (same rationale as COMMIT_META_FORMAT above — %s
// never embeds a raw newline, but joining on one would still be fragile if
// that ever changed); each record is prefixed with \x01, a byte that can't
// appear in any of these fields, so records split unambiguously even though
// `--name-status -z`'s NUL-terminated file line for that commit is glued on
// after the header with no delimiter of its own beyond that leading \x01.
const HISTORY_FORMAT = "\x01%H\x1f%h\x1f%an\x1f%aI\x1f%s";

/**
 * Parses `git log --follow -z --name-status --format=HISTORY_FORMAT`'s
 * output: `-z` NUL-terminates the format line's own end (right before the
 * name-status data) as well as every name-status token, but does NOT insert
 * a NUL between one commit's name-status data and the next commit's leading
 * `\x01` — so records are split on `\x01` first, and each chunk's header is
 * everything up to its own first NUL (the name-status half, after a stray
 * `\n` git still emits there, reuses `parseNameStatus`).
 */
const parseFollowLog = (raw: string, requestedPath: string): HistoryEntry[] => {
  const chunks = raw.split("\x01").filter((chunk) => chunk.length > 0);
  const entries: HistoryEntry[] = [];
  for (const chunk of chunks) {
    const nulIndex = chunk.indexOf("\0");
    const header = nulIndex === -1 ? chunk : chunk.slice(0, nulIndex);
    const afterHeader = nulIndex === -1 ? "" : chunk.slice(nulIndex + 1);
    const nameStatusRaw = afterHeader.startsWith("\n") ? afterHeader.slice(1) : afterHeader;
    const [oid, short, author, date, subject] = header.split("\x1f");
    if (oid === undefined || short === undefined || author === undefined || date === undefined) {
      throw new Error("malformed git log --follow output");
    }
    const [file] = parseNameStatus(nameStatusRaw);
    const entry: HistoryEntry = {
      oid,
      short,
      author,
      date,
      subject: subject ?? "",
      path: file?.path ?? requestedPath,
    };
    if (file && file.status === "renamed" && file.oldPath !== file.path) {
      entry.previousPath = file.oldPath;
    }
    entries.push(entry);
  }
  return entries;
};

/**
 * `path`'s rename-aware commit history up to `rev` (`git log --follow`),
 * oldest renames included via `previousPath` on the commit that performed
 * them. Works against a bare clone: `rev` is always passed explicitly.
 */
export const fileHistory = (rev: string, path: string, dir?: string): HistoryEntry[] => {
  const result = spawnSync(
    "git",
    inDir(dir, [
      "log",
      "--follow",
      "-z",
      "--name-status",
      `--format=${HISTORY_FORMAT}`,
      rev,
      "--",
      path,
    ]),
    { encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || "").trim();
    throw new HistoryError(detail || `git log --follow failed for ${path} at ${rev}`);
  }
  return parseFollowLog(result.stdout ?? "", path);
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
