import { EMPTY_TREE_SHA } from "@purr/scope";
import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptionsWithStringEncoding,
  type SpawnOptions,
} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, utimes } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

import { endInput } from "./childInput.ts";
import { cutStamp, fetchQueue } from "./fetchQueue.ts";
import type { FetchQueue } from "./fetchQueue.ts";
import { ABSENT_BLOB } from "./state.ts";
import {
  BLAME_PINS,
  COMPARE_OPTIONS,
  COMPARE_PINS,
  LOG_PINS,
  PATCH_OPTIONS,
  PATCH_PINS,
} from "./gitPins.ts";
import type { DiffFile, DiffHunk, FileStatus, LineMapHunk, LineMapPayload } from "@purr/api-types";
import { hunkCursor, hunkLine, parseHunkHeader, type HunkCursor } from "@purr/diff";
import { AccountChangedError, type Account, type Lease } from "./account/account.ts";
import { isSameServer, isValidHost, normalizeHost } from "./account/hostProfile.ts";
import {
  gitAuth,
  purrGitConfig,
  resolveEffectiveOriginUrl,
  hasDisallowedLocalConfig,
  verifyUrlUnchanged,
  canonicalHttpsUrl,
} from "./gitAuth.ts";
import { createCache, createDisposerScope, type Cache, type DisposerScope } from "./cache.ts";
import { cacheDir } from "./hostStorage.ts";
import { defaultSshHostOf, isGitUrl, parseRepoUrl } from "./repoResolve.ts";
import { canonicalPath } from "./canonicalPath.ts";
import { mapBounded } from "./mapBounded.ts";
import { isInsideLocalNamespace } from "./providers/local/namespace.ts";

const execFileAsync = promisify(execFile);

/**
 * How purr starts `git`. Every launch in the server (`gitRaw`, `deepen`, the
 * move service and worker, merge-tree) goes through ONE launcher, whose
 * default is Node's `spawn` and `execFile` with `"git"` as the command, so
 * what a caller gets back (a `ChildProcess`, or the rejection `execFile`
 * produces with its `code`, `stderr`, `stdout`, `cmd`, `killed`) is exactly
 * what the builtins give. The server never uses the sync variants.
 *
 * `spawnGit` and `execGit` decide each launch's git policy before the
 * launcher sees it (`gitLaunch`), so a test wrapping the launcher sees the
 * argv, environment and cwd the child really gets.
 */
export interface GitLauncher {
  spawn: (args: string[], options: SpawnOptions) => ChildProcess;
  execFile: (
    args: string[],
    options: ExecFileOptionsWithStringEncoding,
  ) => Promise<{ stdout: string; stderr: string }>;
}

const defaultGitLauncher: GitLauncher = {
  spawn: (args, options) => spawn("git", args, options),
  execFile: (args, options) => execFileAsync("git", args, options),
};

let gitLauncher: GitLauncher = defaultGitLauncher;

/** What a launch adds to the launcher's own options. */
export interface GitLaunchOptions {
  /**
   * The variables this operation needs in a local provider's repository, on
   * top of `localGitEnv`. A GitHub launch ignores them: its `env` already
   * carries them.
   */
  localExtraEnv?: Readonly<Record<string, string>>;
}

/**
 * The only variables a git child in a local provider's repository gets: none
 * of the parent's credentials, git settings or repository overrides.
 */
export const localGitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: "0",
  GIT_PROTOCOL_FROM_USER: "0",
});

/** Local git reaches other repositories through the filesystem alone: no transport. */
const LOCAL_PROTOCOL_ARGS = ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always"];

/** `gitAuth`'s token variables: never in a local provider's git. */
const TOKEN_VARIABLES = ["PURR_GIT_TOKEN", "PURR_GIT_HOST"] as const;

/** Variables that pick a repository other than the launch's directory. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
] as const;

/** A git launch the policy refuses before any child starts. */
export class GitLaunchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitLaunchRefusedError";
  }
}

/** Whether `path` is absolute with no `.` or `..` component: nothing for the OS to resolve. */
const isPlainAbsolute = (path: string): boolean =>
  isAbsolute(path) && !/(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(path);

/**
 * `path` from `base`, as git's `chdir` would reach it. A plain absolute path
 * is taken as written: the directories purr launches git in are carried
 * canonical from where they were selected or created, so the hot path looks
 * nothing up. Anything else (relative, or holding `.` or `..`) is resolved
 * the way the OS does, through the filesystem (`canonicalPath`), so
 * `link/..` is the parent of `link`'s target.
 */
const chdirFrom = (base: string, path: string): string =>
  isPlainAbsolute(path) ? resolve(path) : canonicalPath(path, base);

/**
 * The directory a launch runs in: its `-C <dir>` options (read past any
 * leading `-c <setting>`, each `-C` relative to the one before, as git
 * reads them), else `cwd`, else the process's working directory, which the
 * kernel answers already canonical.
 */
export const effectiveGitDir = (args: readonly string[], cwd: SpawnOptions["cwd"]): string => {
  let dir = process.cwd();
  if (cwd !== undefined) dir = chdirFrom(dir, typeof cwd === "string" ? cwd : fileURLToPath(cwd));
  for (let i = 0; i + 1 < args.length; i += 2) {
    const option = args[i];
    const value = args[i + 1] ?? "";
    if (option === "-C") {
      if (value !== "") dir = chdirFrom(dir, value);
    } else if (option !== "-c") {
      break;
    }
  }
  return dir;
};

/**
 * Whether a repository-selection value read at `dir` points into a namespace: resolved
 * through the filesystem on every launch that carries one, so a target created since is seen.
 */
const pointsIntoNamespace = (dir: string, value: string): boolean =>
  isInsideLocalNamespace(canonicalPath(value, dir));

/**
 * The git policy, decided by the launch's directory alone: inside a local
 * provider namespace (`providers/local/namespace.ts`), the caller's
 * environment is replaced with `localGitEnv` plus the operation's
 * `localExtraEnv`, and git may reach no transport; anywhere else the launch
 * passes through exactly as the caller built it (`gitEnv()`, or `gitAuth`'s
 * completed environment). Directories are compared canonical: a repository
 * directory is canonicalized where it is selected or created.
 *
 * Refused before any child starts, reading the environment the caller
 * supplied or, when it supplied none, the inherited one: a local launch
 * carrying `gitAuth`'s token variables, and any launch whose environment
 * points git's repository variables into a namespace. A local launch never
 * silently drops either: the caller learns its environment was wrong.
 */
export const gitLaunch = <O extends SpawnOptions>(
  args: string[],
  { localExtraEnv, ...options }: O & GitLaunchOptions,
): { args: string[]; options: Omit<O, "localExtraEnv"> } => {
  const dir = effectiveGitDir(args, options.cwd);
  const local = isInsideLocalNamespace(dir);
  const env = options.env ?? process.env;
  for (const name of REPOSITORY_VARIABLES) {
    const value = env[name];
    if (value && pointsIntoNamespace(dir, value)) {
      throw new GitLaunchRefusedError(
        `git ${args.join(" ")}: ${name} points into a local provider's storage`,
      );
    }
  }
  if (!local) return { args, options };
  for (const name of TOKEN_VARIABLES) {
    if (env[name] !== undefined) {
      throw new GitLaunchRefusedError(
        `git ${args.join(" ")}: a local provider's git never carries ${name}`,
      );
    }
  }
  return {
    args: [...LOCAL_PROTOCOL_ARGS, ...args],
    options: { ...options, env: { ...localGitEnv(), ...localExtraEnv } },
  };
};

/** Starts `git args` with the current launcher, under the launch's git policy. */
export const spawnGit = (
  args: string[],
  options: SpawnOptions & GitLaunchOptions,
): ChildProcess => {
  const launch = gitLaunch(args, options);
  return gitLauncher.spawn(launch.args, launch.options);
};

/** Runs `git args` to its end with the current launcher, under the launch's git policy. */
export const execGit = async (
  args: string[],
  options: ExecFileOptionsWithStringEncoding & GitLaunchOptions,
): Promise<{ stdout: string; stderr: string }> => {
  const launch = gitLaunch(args, options);
  return gitLauncher.execFile(launch.args, launch.options);
};

/**
 * Test seam: replaces the launcher with `wrap(current)` (to count launches or
 * to fail them) and returns the function that puts the previous one back.
 */
export const setGitLauncherForTests = (wrap: (base: GitLauncher) => GitLauncher): (() => void) => {
  const previous = gitLauncher;
  gitLauncher = wrap(previous);
  return () => {
    gitLauncher = previous;
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const MAX_BUFFER = 64 * 1024 * 1024;

/** Minimal shape of a PR needed to fetch and diff it. */
export interface PullRequestRef {
  number: number;
  baseRefName: string;
  headRefOid?: string;
  baseTip?: string | null;
  commits: { oid: string }[];
  totalCommits?: number;
}

/** How much of a clone's history is present locally. */
export type CloneHistory = "full" | "shallow";

/** The shas to diff between, for a fetched PR. */
export interface PullRequestRange {
  head: string;
  base: string;
  baseIsMergeBase: boolean;
  /** Whether the clone these shas live in is depth-limited (design §3.1). */
  history: CloneHistory;
  /** The PR's commits (`base..head`), oldest first, in GitHub's order. */
  commits: { oid: string }[];
}

/** Metadata for a single commit. */
export interface CommitMeta {
  oid: string;
  short: string;
  author: string;
  date: string;
  /** Parent oids, first parent first (none for a root commit). */
  parents: string[];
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
  /** Caller-supplied paths, always wrapped with literalPathspec. */
  paths?: string[];
  oldPath?: string;
  context?: number;
  /** False to show a renamed file as one removed and one added. */
  renames?: boolean;
  dir?: string;
}

/**
 * Every exported function takes an optional repo `dir` and runs `git -C dir`,
 * so a session can point at any clone — the cwd, a saved path, or the bare
 * auto-clone cache — without changing the process working directory.
 */
export const inDir = (dir: string | undefined, args: string[]): string[] =>
  dir ? ["-C", dir, ...args] : args;

export const literalPathspec = (path: string): string => `:(literal)${path}`;

/** Flags that keep a repository's own diff drivers and textconv filters out of purr's output. */
const NO_DRIVERS = ["--no-ext-diff", "--no-textconv"] as const;

export interface GitArgv {
  /** Global `-c key=value` pairs from `gitPins.ts`, placed before the subcommand. */
  pins?: readonly string[];
  /** The subcommand and its options, e.g. ["diff", "--name-status", "-z"]. */
  options: readonly string[];
  /** Revisions (and rev:path specs); preceded by --end-of-options when present. */
  revs?: readonly string[];
  /** purr's own pathspecs (globs, excludes), passed verbatim. */
  pathspecs?: readonly string[];
  /** Caller-supplied paths, always wrapped with literalPathspec. */
  paths?: readonly string[];
}

/**
 * Builds a git argv in the one safe order: subcommand and options, then
 * `--end-of-options` and the revisions, then `--`, purr's own pathspecs
 * (passed through) and caller paths (always `:(literal)`). Revisions and paths
 * can come from a PR, so neither can ever be read as an option or as pathspec magic.
 * Raw argv arrays are fine only when no argument comes from outside git.ts (purr's
 * own constants and oids it just produced); anything else goes through gitArgv.
 */
export const gitArgv = ({
  pins = [],
  options,
  revs = [],
  pathspecs = [],
  paths = [],
}: GitArgv): string[] => [
  ...pins,
  ...options,
  ...(revs.length > 0 ? ["--end-of-options", ...revs] : []),
  ...(pathspecs.length + paths.length > 0
    ? ["--", ...pathspecs, ...paths.map(literalPathspec)]
    : []),
];

/**
 * The environment EVERY git spawn in purr runs with.
 *
 * The three variables all say the same thing in three dialects git and its
 * credential helpers understand: never ask a human. Without them a fetch whose
 * credential helper produces nothing — an expired `gh` token, a helper
 * configured for a different host, a private repo the user lost access to —
 * blocks on a terminal prompt instead of failing. Verified with a pty: a
 * fetch with a silent helper sat on `Username for 'https://github.com':`
 * indefinitely; with these three set it exits in well under a second and its
 * stderr classifies as `auth`.
 *
 * That distinction matters twice over here. A blocked fetch holds its
 * request open forever, so the PR it serves never answers. And a blocked background deepen
 * step holds its clone's fetch-queue lane forever, so every later fetch for
 * that repo queues behind a child nobody will ever answer.
 *
 * `GIT_ASKPASS` is set to the EMPTY string rather than unset: unset, git falls
 * back to `SSH_ASKPASS` and then to the tty, which is exactly the path being
 * closed. `GCM_INTERACTIVE=never` covers Git Credential Manager, which has its
 * own GUI prompt and ignores `GIT_TERMINAL_PROMPT`.
 *
 * `LC_ALL=C` keeps git's messages in English and its byte rules fixed,
 * whatever locale purr was started in: purr reads git's stderr (a failure's
 * cause, a fetch's progress, a missing object's id) and `git grep -i` folds
 * case by the locale. `LANGUAGE` is emptied too, so no gettext build can
 * prefer it over the C locale.
 */
export const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  LC_ALL: "C",
  LANGUAGE: "",
});

/** Git said more than purr reads of one run, and would again. */
class OutputTooLargeError extends Error {
  constructor(args: readonly string[]) {
    super(`git ${args.join(" ")}: output exceeds ${MAX_BUFFER} bytes`);
    this.name = "OutputTooLargeError";
  }
}

/**
 * One git run: its exit status and raw output, without blocking the event
 * loop. Settles on the child's `close` (every pipe drained), never `exit`.
 * `input` goes to stdin through `endInput`, which tolerates a child that
 * exits before reading it. Stdout or stderr past `MAX_BUFFER` kills the child
 * and rejects. An aborted `signal` kills the child and rejects with its reason.
 *
 * The environment is read per call, never snapshotted: `process.env` is
 * mutated at runtime (the test fleet puts its fake `gh` on `PATH` after this
 * module loads, and `!gh auth git-credential` resolves `gh` from `PATH` at
 * fetch time).
 */
export const gitRaw = (
  args: string[],
  {
    input = "",
    env = gitEnv(),
    localExtraEnv,
    signal,
    cwd,
  }: {
    input?: string | Uint8Array;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    /** Where git starts, for a command with no `-C` (the process's working directory by default). */
    cwd?: string;
  } & GitLaunchOptions = {},
): Promise<{ status: number | null; stdout: Buffer; stderr: string }> =>
  new Promise((done, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawnGit(args, {
      env,
      stdio: "pipe",
      ...(localExtraEnv ? { localExtraEnv } : {}),
      ...(cwd === undefined ? {} : { cwd }),
    });
    const { stdout, stderr } = child;
    // `stdio: "pipe"` always gives both; a launcher that does not would lose
    // the run's output without a word, so it fails the run instead.
    if (!stdout || !stderr) {
      child.kill();
      reject(new Error(`git ${args.join(" ")}: launched without stdout and stderr pipes`));
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    // Why the run was stopped. It settles once the child has exited, so a
    // caller that awaited a cancelled run knows its git is gone.
    let stopped: { reason: unknown } | null = null;
    const stop = (reason: unknown): void => {
      if (stopped) return;
      stopped = { reason };
      child.kill();
    };
    const onAbort = (): void => stop(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BUFFER) {
        stop(new OutputTooLargeError(args));
        return;
      }
      out.push(chunk);
    });
    let errSize = 0;
    stderr.on("data", (chunk: Buffer) => {
      errSize += chunk.length;
      if (errSize > MAX_BUFFER) {
        stop(new Error(`git ${args.join(" ")}: stderr exceeds ${MAX_BUFFER} bytes`));
        return;
      }
      err.push(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => {
      signal?.removeEventListener("abort", onAbort);
      if (stopped) {
        reject(stopped.reason);
        return;
      }
      done({
        status,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    endInput(child.stdin, input);
  });

/** One git run: its exit status and UTF-8 output. */
const runGit = async (
  args: string[],
  input?: string,
  env: NodeJS.ProcessEnv = gitEnv(),
  cwd?: string,
  signal?: AbortSignal,
): Promise<{ status: number | null; stdout: string; stderr: string }> => {
  const result = await gitRaw(args, {
    input: input ?? "",
    env,
    ...(cwd === undefined ? {} : { cwd }),
    ...(signal === undefined ? {} : { signal }),
  });
  return { ...result, stdout: result.stdout.toString("utf8") };
};

/**
 * A failed `git` run. `status` and `stderr` are what the server's error
 * mapping reads (`"stderr" in error`).
 */
export class GitError extends Error {
  readonly args: readonly string[];
  readonly status: number | null;
  readonly stderr: string;
  constructor(args: readonly string[], status: number | null, stderr: string) {
    super(`git ${args.join(" ")} exited ${String(status)}: ${stderr.trim()}`);
    this.args = args;
    this.status = status;
    this.stderr = stderr;
  }
}

/**
 * Maps known actionable git stderr patterns to fixed, path-free descriptions.
 * Falls back to "command failed" so raw paths, argv, and internal details
 * are never leaked to clients.
 */
export const describeGitFailure = (stderr: string): string => {
  const lower = stderr.toLowerCase();
  if (
    lower.includes("could not read username") ||
    lower.includes("authentication failed") ||
    lower.includes("terminal prompts disabled")
  ) {
    return "GitHub refused purr's credentials for this repository";
  }
  if (lower.includes("not a git repository")) {
    return "the repository clone is missing or damaged";
  }
  if (
    lower.includes("bad object") ||
    lower.includes("unable to read tree") ||
    lower.includes("did not match any file(s)") ||
    lower.includes("unknown revision")
  ) {
    return "a commit or file purr needs is missing from the local clone";
  }
  return "command failed";
};

/**
 * Thrown by `git`/`gitOrNull` when git couldn't even START the operation because
 * the repo directory itself is gone — evicted from the cache mid-session
 * (`storage.ts`'s janitor, or a `purr gc` from another process/terminal,
 * neither of which this process's own protected set can see once the
 * clone is actually gone), moved, or never there. Distinct from an
 * ORDINARY git failure against a repo that IS there (unknown revision, a
 * path that doesn't exist at that rev, …), which `gitOrNull` still folds
 * into `null` — those are legitimate "nothing here" answers; a missing
 * repo directory is not, and a caller that reads `null` as "empty" must
 * not read THIS the same way. That conflation is exactly what used to
 * serve a silent 200 with an empty diff/line array for a clone evicted
 * out from under a live session instead of any kind of error.
 */
export class RepoMissingError extends Error {}

/** `git -C <gone-dir> …`'s own, stable wording for "that directory doesn't exist". */
const REPO_MISSING_PATTERN = /fatal: cannot change to ['"][^'"]*['"]: No such file or directory/;

/** Trimmed stdout of one git run; throws `GitError` on a non-zero exit. */
export const git = async (...args: string[]): Promise<string> => {
  const { status, stdout, stderr } = await runGit(args);
  if (status === 0) return stdout.trim();
  if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
  throw new GitError(args, status, stderr);
};

/**
 * Untrimmed stdout of one git run, `input` on stdin; throws `GitError` on a
 * non-zero exit. For request paths that keep the output's exact bytes.
 */
export const gitText = async (args: string[], input?: string): Promise<string> => {
  const { status, stdout, stderr } = await runGit(args, input);
  if (status === 0) return stdout;
  if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
  throw new GitError(args, status, stderr);
};

/** `gitOrNull`, its git ended when `signal` aborts: it then rejects with the signal's reason. */
export const gitOrNullUntil = async (
  signal: AbortSignal | undefined,
  args: string[],
): Promise<string | null> => {
  const { status, stdout, stderr } = await runGit(args, undefined, undefined, undefined, signal);
  if (status === 0) return stdout;
  if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
  return null;
};

/** Untrimmed stdout, or null on a non-zero exit; `RepoMissingError` when the clone is gone. */
export const gitOrNull = (...args: string[]): Promise<string | null> =>
  gitOrNullUntil(undefined, args);

export const insideRepo = async (): Promise<boolean> =>
  (await gitOrNull("rev-parse", "--git-dir")) !== null;

/** Whether `oid` exists and resolves to a commit object in `dir`. */
export const hasCommit = async (oid: string, dir?: string): Promise<boolean> => {
  try {
    return (await runGit(inDir(dir, ["cat-file", "-e", `${oid}^{commit}`]))).status === 0;
  } catch {
    return false;
  }
};

/**
 * The clone lacks a revision a read is pinned to, or some of its objects: git pruned them after
 * a force-push, or never downloaded them.
 */
export class RevisionMissingError extends Error {
  constructor(object: string) {
    super(`${object} is not in the clone`);
    this.name = "RevisionMissingError";
  }
}

/**
 * Throws `RevisionMissingError` when the clone lacks `oid`, without fetching it. Any other
 * failure to tell is git's own error, never taken for a missing object.
 */
export const requireObject = async (oid: string, options: WalkOptions = {}): Promise<void> => {
  const args = ["cat-file", "-e", oid];
  const { status, stderr } = await walkGit(args, options);
  if (status === 0) return;
  // Git before 2.45 dies on an object a partial clone lacks, instead of answering 1.
  if (status === 1 || stderr.includes(`could not fetch ${oid} from promisor remote`)) {
    throw new RevisionMissingError(oid);
  }
  if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
  throw new GitError(args, status, stderr);
};

/** `requireObject` for `rev`, a commit or a tree, and for the commit's own tree. */
export const requireTreeOf = async (rev: string, options: WalkOptions = {}): Promise<void> => {
  await requireObject(rev, options);
  const { stdout } = await walkGit(["cat-file", "commit", rev], options);
  const tree = /^tree ([0-9a-f]+)$/m.exec(stdout.toString("utf8"))?.[1];
  if (tree !== undefined) await requireObject(tree, options);
};

/** Whether any object (commit, tree, blob) named `oid` exists in `dir`. */
export const hasObject = async (oid: string, dir?: string): Promise<boolean> => {
  try {
    return (await gitOrNull(...inDir(dir, ["cat-file", "-e", oid]))) !== null;
  } catch {
    return false;
  }
};

/**
 * `missingObjects`, without blocking the event loop — and failing safe the
 * other way: a git failure answers "all of them", so the caller treats every
 * one as gone rather than present.
 */
export const missingObjects = async (oids: readonly string[], dir?: string): Promise<Set<string>> =>
  (await missingObjectsChecked(oids, dir)) ?? new Set(oids);

/** `missingObjects`, or null when git did not say. */
export const missingObjectsChecked = async (
  oids: readonly string[],
  dir?: string,
): Promise<Set<string> | null> => {
  if (oids.length === 0) return new Set();
  try {
    const r = await runGit(
      inDir(dir, ["cat-file", "--batch-check=%(objectname)"]),
      `${oids.join("\n")}\n`,
    );
    if (r.status !== 0) return null;
    const missing = new Set<string>();
    for (const line of r.stdout.split("\n")) {
      const m = /^(\S+) missing$/.exec(line);
      if (m) missing.add(m[1]!);
    }
    return missing;
  } catch {
    return null;
  }
};

/** `git merge-base --is-ancestor` — false (never a throw) for unknown revisions. */
export const isAncestor = async (ancestor: string, rev: string, dir?: string): Promise<boolean> => {
  try {
    return (
      (await gitOrNull(...inDir(dir, ["merge-base", "--is-ancestor", ancestor, rev]))) !== null
    );
  } catch {
    return false;
  }
};

/** A line git prints when something failed, with whatever status it exits: `gitEnv` keeps it English. */
const GIT_FAILURE_LINE = /^(?:error|fatal): /m;

/**
 * Which of `oids` each of them descends from, never itself: `isAncestor` for every pair, in far
 * fewer git launches. Commits that lie on one line take one launch each, less one. git prints no
 * more than `oids` back, however long the histories are. Throws when git cannot tell, where
 * `isAncestor` answers false.
 */
export const ancestorsAmong = async (
  oids: readonly string[],
  dir?: string,
): Promise<Map<string, ReadonlySet<string>>> => {
  /** What `git merge-base` prints; null for its "no" (exit 1). */
  const ask = async (...asked: string[]): Promise<string | null> => {
    const args = inDir(dir, ["merge-base", ...asked]);
    const { status, stdout, stderr } = await runGit(args);
    if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
    // A commit missing from the middle of a history is an error line, and still exit 0 or 1.
    if ((status !== 0 && status !== 1) || GIT_FAILURE_LINE.test(stderr)) {
      throw new GitError(args, status, stderr);
    }
    return status === 0 ? stdout : null;
  };

  // Peeled into layers: the commits no other one left descends from, then those of the rest. A
  // commit's ancestors are all in later layers than its own.
  const layers: string[][] = [];
  let left = [...new Set(oids)];
  while (left.length > 0) {
    const tips =
      left.length === 1
        ? left
        : ((await ask("--independent", ...left)) ?? "").split("\n").filter(Boolean);
    const rest = left.filter((oid) => !tips.includes(oid));
    if (rest.length === left.length) throw new Error("git named no tip among the commits");
    layers.push(tips);
    left = rest;
  }

  const found = new Map<string, ReadonlySet<string>>();
  const later: string[] = [];
  for (const layer of layers.toReversed()) {
    for (const oid of layer) {
      // Every commit in a later layer is an ancestor of some tip: with one tip, of that one.
      const ancestors = new Set(layer.length === 1 ? later : []);
      for (const other of later) {
        if (ancestors.has(other) || (await ask("--is-ancestor", other, oid)) === null) continue;
        ancestors.add(other);
        for (const above of found.get(other) ?? []) ancestors.add(above);
      }
      found.set(oid, ancestors);
    }
    // Nearest layer first: its ancestors then need no question of their own.
    later.unshift(...layer);
  }
  return found;
};

/** What an in-memory `git merge-tree --write-tree` produced. */
export type MergeTreeResult =
  | { kind: "clean"; tree: string }
  /** Exit 1: `tree` is git's conflicted result, `conflicted` the paths it lists as conflicted. */
  | { kind: "conflict"; tree?: string; conflicted?: string[] }
  | { kind: "unsupported" }
  | { kind: "no-write-tree" }
  | { kind: "error"; message: string };

/**
 * Whether this process's git accepts `-X` on `merge-tree` (git 2.43+):
 * undefined until the first `favorOurs` attempt answers.
 */
let mergeTreeFavorOursSupported: boolean | undefined;

export const resetMergeTreeCapabilityForTests = (): void => {
  mergeTreeFavorOursSupported = undefined;
};

/**
 * `git merge-tree --write-tree [-X ours] ours theirs` (git >= 2.38), async.
 * Exit 0 is a clean merge whose first stdout line is the tree. Exit 1 plus a
 * tree oid on stdout is a conflicted merge — with `-X ours` that means a
 * STRUCTURAL conflict (modify/delete, rename/rename, directory/file, mode,
 * submodule), since content conflicts resolve to `ours`. A git that rejects
 * `-X` answers `unsupported` once; the capability is then cached and later
 * calls run without `-X`. Anything else is an error. Writes only loose
 * objects — never a ref, the index or the worktree.
 */
/**
 * `merge-tree --write-tree -z --name-only` output: the tree, then each
 * conflicted path, each NUL-ended, then an empty field before the
 * informational messages.
 */
const mergeTreeFields = (stdout: string): { tree: string; conflicted: string[] } => {
  const [tree = "", ...rest] = stdout.split("\0");
  const end = rest.indexOf("");
  return { tree: tree.trim(), conflicted: end === -1 ? rest : rest.slice(0, end) };
};

export const mergeTreeWriteTree = async (
  ours: string,
  theirs: string,
  dir?: string,
  options: { favorOurs?: boolean } = {},
): Promise<MergeTreeResult> => {
  const favorOurs = options.favorOurs === true && mergeTreeFavorOursSupported !== false;
  const args = [
    "merge-tree",
    "--write-tree",
    "-z",
    "--name-only",
    ...(favorOurs ? ["-X", "ours"] : []),
    ours,
    theirs,
  ];
  try {
    const { stdout } = await execGit(inDir(dir, args), {
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
      env: gitEnv(),
    });
    if (favorOurs) mergeTreeFavorOursSupported = true;
    const { tree } = mergeTreeFields(stdout);
    return /^[0-9a-f]{40}$/.test(tree)
      ? { kind: "clean", tree }
      : { kind: "error", message: `unexpected merge-tree output: ${tree}` };
  } catch (error) {
    const stderr = isRecord(error) && typeof error.stderr === "string" ? error.stderr : "";
    if (/unknown option [`']write-tree'/.test(stderr)) return { kind: "no-write-tree" };
    if (
      favorOurs &&
      mergeTreeFavorOursSupported === undefined &&
      /unknown (switch|option)/.test(stderr)
    ) {
      mergeTreeFavorOursSupported = false;
      return { kind: "unsupported" };
    }
    if (isRecord(error) && error.code === 1 && typeof error.stdout === "string") {
      const { tree, conflicted } = mergeTreeFields(error.stdout);
      if (/^[0-9a-f]{40}$/.test(tree)) {
        if (favorOurs) mergeTreeFavorOursSupported = true;
        return { kind: "conflict", tree, conflicted };
      }
    }
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
};

/** The NUL-separated fields of a `-z` listing. */
const nulFields = (out: string): string[] => out.split("\0").filter(Boolean);

/** Which of `paths` exist in `rev`'s tree (as a file or a directory), by async git. */
export const presentPaths = async (
  rev: string,
  paths: readonly string[],
  dir?: string,
): Promise<Set<string>> => {
  if (paths.length === 0) return new Set();
  const result = await runGit(
    inDir(
      dir,
      gitArgv({
        options: ["ls-tree", "-z", "--name-only", "--full-tree"],
        revs: [rev],
        paths,
      }),
    ),
  );
  return new Set(result.status === 0 ? nulFields(result.stdout) : []);
};

/** One level of a tree: entry name → its `mode type oid` (as ls-tree prints it). */
type TreeLevel = Map<string, string>;

/** A pending change at one name: `set` replaces the whole entry (null removes it), `children` changes inside it. */
interface TreeChange {
  set?: string | null;
  children: Map<string, TreeChange>;
}

/** `listing` (an `ls-tree -z` level) without the entry `field`; null when it isn't there. */
const withoutField = (listing: Buffer, field: string): Buffer | null => {
  const entry = Buffer.from(field);
  if (listing.subarray(0, entry.length).equals(entry)) return listing.subarray(entry.length);
  const at = listing.indexOf(Buffer.concat([Buffer.from([0]), entry]));
  if (at === -1) return null;
  return Buffer.concat([listing.subarray(0, at + 1), listing.subarray(at + 1 + entry.length)]);
};

/**
 * `tree` with everything at and under each of `paths` replaced by
 * `source`'s: a file, a directory's whole contents, or nothing when `source`
 * has neither (so a file/directory collision takes `source`'s side either
 * way, and a name `source` lacks, like git's renamed-aside copies, goes). A
 * path under another listed path is carried by it. A file standing where an
 * absent path's directory would be is unrelated and stays.
 *
 * Composed with `mktree`, one level at a time, only along the changed
 * paths' directories: the work is proportional to what changes and to the
 * width of the directories above it, never to the size of a replaced
 * subtree or of the whole tree, and nothing touches an index (purr's clones
 * are bare). All git runs are async, and a level is edited as raw bytes,
 * never walked entry by entry, so a wide directory doesn't hold the event
 * loop.
 * Null when git refuses any step.
 */
export const treeWithEntriesOf = async (
  tree: string,
  source: string,
  paths: readonly string[],
  dir?: string,
): Promise<string | null> => {
  const run = async (args: string[], input?: string): Promise<string | null> => {
    const result = await runGit(inDir(dir, args), input);
    return result.status === 0 ? result.stdout : null;
  };
  const entriesOf = (listing: string): TreeLevel => {
    const level: TreeLevel = new Map();
    for (const field of nulFields(listing)) {
      const tab = field.indexOf("\t");
      level.set(field.slice(tab + 1), field.slice(0, tab));
    }
    return level;
  };
  const listed = new Set(paths);
  const outermost = [...listed].filter((path) => {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      if (listed.has(path.slice(0, at))) return false;
    }
    return true;
  });
  // Source's entry at each path, as one non-recursive listing (it lists only
  // the paths asked for, since none lies under another).
  const sourced =
    outermost.length > 0
      ? await run(
          gitArgv({
            options: ["ls-tree", "-z", "--full-tree"],
            revs: [source],
            paths: outermost,
          }),
        )
      : "";
  if (sourced === null) return null;
  const wanted = entriesOf(sourced);
  const root: TreeChange = { children: new Map() };
  for (const path of outermost) {
    let node = root;
    for (const part of path.split("/")) {
      const next = node.children.get(part) ?? { children: new Map() };
      node.children.set(part, next);
      node = next;
    }
    node.set = wanted.get(path) ?? null;
  }
  // Applies `node`'s changes to the tree `oid` (null: none there yet).
  // Answers the new tree, or "" when it ends up empty (and goes).
  const apply = async (oid: string | null, node: TreeChange): Promise<string | null> => {
    const names = [...node.children.keys()];
    const [whole, current] =
      oid === null
        ? [{ status: 0, stdout: Buffer.alloc(0) }, ""]
        : await Promise.all([
            gitRaw(inDir(dir, gitArgv({ options: ["ls-tree", "-z", "--full-tree"], revs: [oid] }))),
            run(
              gitArgv({
                options: ["ls-tree", "-z", "--full-tree"],
                revs: [oid],
                paths: names,
              }),
            ),
          ]);
    if (whole.status !== 0 || current === null) return null;
    const existing = entriesOf(current);
    const results = await Promise.all(
      names.map(async (name): Promise<[string, string | null] | null> => {
        const child = node.children.get(name);
        if (child === undefined) return null;
        if (child.set !== undefined) return [name, child.set];
        const entry = existing.get(name) ?? null;
        const [mode, type, inner] = (entry ?? "").split(" ");
        const isTree = type === "tree" && mode === "040000";
        const sub = await apply(isTree ? (inner ?? null) : null, child);
        if (sub === null) return null;
        if (sub !== "") return [name, `040000 tree ${sub}`];
        // Nothing to put here: an emptied directory goes, a file stays.
        return [name, isTree ? null : entry];
      }),
    );
    let kept: Buffer | null = whole.stdout;
    for (const [name, entry] of existing) kept = kept && withoutField(kept, `${entry}\t${name}\0`);
    if (kept === null) return null;
    let added = "";
    for (const result of results) {
      if (result === null) return null;
      const [name, entry] = result;
      if (entry !== null) added += `${entry}\t${name}\0`;
    }
    if (kept.length === 0 && added === "") return "";
    const made = await gitRaw(inDir(dir, ["mktree", "-z"]), {
      input: Buffer.concat([kept, Buffer.from(added)]),
    });
    const madeTree = made.status === 0 ? made.stdout.toString("utf8").trim() : "";
    return /^[0-9a-f]{40}$/.test(madeTree) ? madeTree : null;
  };
  const out = await apply(tree, root);
  if (out === null) return null;
  return out === "" ? EMPTY_TREE_SHA : out;
};

/**
 * `commitTree`'s fixed dates, which a local provider's git needs too (its
 * identity is the `-c user.*` in the argv).
 */
const COMMIT_TREE_DATES = {
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_DATE: "@0 +0000",
} as const;

/**
 * `git commit-tree tree -p …` with a fixed identity, dates and message, so
 * the same inputs always give the same commit and a clone with no
 * configured identity still works. Writes one loose object, never a ref.
 */
export const commitTree = async (
  tree: string,
  parents: readonly string[],
  dir?: string,
): Promise<string | null> => {
  try {
    const result = await gitRaw(
      inDir(dir, [
        "-c",
        "user.name=purr",
        "-c",
        "user.email=purr@localhost",
        "commit-tree",
        tree,
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        "purr virtual merge base",
      ]),
      {
        env: {
          ...gitEnv(),
          GIT_AUTHOR_NAME: "purr",
          GIT_AUTHOR_EMAIL: "purr@localhost",
          GIT_COMMITTER_NAME: "purr",
          GIT_COMMITTER_EMAIL: "purr@localhost",
          ...COMMIT_TREE_DATES,
        },
        localExtraEnv: COMMIT_TREE_DATES,
      },
    );
    if (result.status !== 0) return null;
    const oid = result.stdout.toString("utf8").trim();
    return /^[0-9a-f]{40}$/.test(oid) ? oid : null;
  } catch {
    return null;
  }
};

/** `git merge-base --all a b` — every best common ancestor; empty when unrelated or unknown. */
export const mergeBasesAll = async (a: string, b: string, dir?: string): Promise<string[]> => {
  try {
    return ((await gitOrNull(...inDir(dir, ["merge-base", "--all", a, b]))) ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{40}$/.test(line));
  } catch {
    return [];
  }
};

/** An https URL spelled without `:443`, which is no port; any other as it is. */
const withoutDefaultPort = (url: string): string => url.replace(/^(https:\/\/[^/@]+):443\//, "$1/");

/**
 * The `owner/repo` that `remote` (a clone's remote, as git takes it) names on `wanted`, a host as
 * `normalizeHost` spells it; null when it names none there.
 *
 * A path names a host only by its directories: a local mirror laid out as `<host>/<owner>/<repo>`
 * is that repository, and nothing is fetched from it with a token.
 *
 * An ssh host may be an alias from the reader's ssh config: only one under the host's own name
 * (`work.github.com`, one of two accounts) is looked up, and ssh must answer the host itself.
 */
const repoOnHost = async (
  remote: string,
  wanted: string,
  sshHostOf: (alias: string) => Promise<string>,
): Promise<string | null> => {
  const url = remote.replace(/\/+$/, "");
  // As git reads it: a colon before the first slash makes it remote, a drive letter's aside.
  if (/^(?:file:|[a-z]:\/)/i.test(url) || !/^[^/]+:/.test(url)) {
    const [segment, owner, repo] = url
      .replace(/\.git$/, "")
      .split("/")
      .slice(-3);
    const named =
      segment !== undefined && segment === segment.toLowerCase() && isSameServer(segment, wanted);
    return named && owner && repo ? `${owner}/${repo}` : null;
  }
  if (!isGitUrl(url)) return null;
  let overSsh = false;
  const parsed = await parseRepoUrl(
    // ssh's `host:/owner/repo` is `host:owner/repo`, spelled from the root.
    url.replace(/^([^/]+:)\/(?!\/)/, "$1"),
    async (alias) => {
      overSsh = true;
      return alias.toLowerCase().endsWith(`.${wanted}`) ? sshHostOf(alias) : alias;
    },
    "",
  );
  if (!parsed || !isValidHost(parsed.host)) return null;
  // `normalizeHost` folds every `*.github.com`, an alias that leads elsewhere included.
  const actual = overSsh ? parsed.host : normalizeHost(parsed.host);
  return isSameServer(actual, wanted) ? `${parsed.owner}/${parsed.repo}` : null;
};

/**
 * The `owner/repo` a clone's `origin` points at on `host`, or null when it is unreadable or
 * another host's.
 *
 * The URL git uses names it (the reader's `insteadOf` may expand a prefix such as `gh:`). When
 * that names none on this host, the URL as configured does: a rewrite to a caching mirror says
 * how the repository is reached, not which one it is.
 */
export const remoteRepoOf = async (
  dir: string,
  host: string,
  sshHostOf: (alias: string) => Promise<string> = defaultSshHostOf,
): Promise<string | null> => {
  const effective = (await gitOrNull(...inDir(dir, ["remote", "get-url", "origin"])))?.trim();
  if (!effective) return null;
  const wanted = normalizeHost(host);
  const named = await repoOnHost(effective, wanted, sshHostOf);
  if (named) return named;
  // Of several, git fetches from the first.
  const [configured] = (
    (await gitOrNull(...inDir(dir, ["config", "--get-all", "remote.origin.url"]))) ?? ""
  ).split("\n");
  return configured && configured !== effective ? repoOnHost(configured, wanted, sshHostOf) : null;
};

/* ------------------------------------------------------- shallow primitives
 *
 * `git rev-parse --is-shallow-repository` is the SINGLE source of truth for
 * "this clone is depth-limited" — no marker file is written anywhere, so
 * there is nothing to migrate and nothing that can drift (§3.7).
 */

/** True when `dir` is a shallow clone (`git rev-parse --is-shallow-repository`). */
export const isShallowRepository = async (dir?: string): Promise<boolean> =>
  (await gitOrNull(...inDir(dir, ["rev-parse", "--is-shallow-repository"])))?.trim() === "true";

/** `full` or `shallow` for a clone — the wire-shaped form of `isShallowRepository`. */
export const cloneHistoryOf = async (dir?: string): Promise<CloneHistory> =>
  (await isShallowRepository(dir)) ? "shallow" : "full";

const createShallowFilePathsCache = (scope: DisposerScope): Cache<string, string | null> =>
  createCache<string, string | null>(
    {
      name: "git-shallow-file-paths",
      invalidation: {
        on: "never",
        why: "git internal path for clone repository is invariant",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  );

// oxlint-disable-next-line purr/no-adhoc-state -- index: shallow file paths caches by scope
const shallowFilePathsCaches = new WeakMap<DisposerScope, Cache<string, string | null>>();

const shallowFilePathsCacheOf = (scope: DisposerScope): Cache<string, string | null> => {
  let cache = shallowFilePathsCaches.get(scope);
  if (!cache) {
    cache = createShallowFilePathsCache(scope);
    shallowFilePathsCaches.set(scope, cache);
  }
  return cache;
};

const processShallowFilePathsScope: DisposerScope = createDisposerScope();

/**
 * Absolute path of the clone's `shallow` file, whether or not it exists.
 * `--git-path` answers relative to the process's cwd, which `-C dir` has
 * already moved to `dir` — so a relative answer is relative to `dir`.
 */
export const shallowFilePath = async (
  dir?: string,
  deps?: { scope?: DisposerScope },
): Promise<string | null> => {
  const key = dir ?? process.cwd();
  const cache = shallowFilePathsCacheOf(deps?.scope ?? processShallowFilePathsScope);
  const peeked = cache.peek(key);
  if (peeked && peeked.value !== null) return peeked.value;
  const answer = await cache.get(key, async () => {
    const path = (await gitOrNull(...inDir(dir, ["rev-parse", "--git-path", "shallow"])))?.trim();
    if (!path) return { kind: "failure", value: null };
    const absolute = isAbsolute(path) ? path : join(key, path);
    return { kind: "ok", value: absolute };
  });
  return answer.value;
};

/**
 * What history the clone holds, as an identity: `full`, or a hash of its
 * `shallow` file. Every deepen step rewrites that file, so anything computed
 * under one state is recognisably stale under the next.
 */
export const historyState = async (dir?: string): Promise<string> => {
  const path = await shallowFilePath(dir);
  if (path === null) return "full";
  try {
    const content = await readFile(path);
    return `shallow:${createHash("sha256").update(content).digest("hex").slice(0, 32)}`;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return "full";
    throw error;
  }
};

/**
 * The oids of the clone's shallow roots — commits whose parents have been
 * grafted away. Empty on a complete clone (no `shallow` file at all).
 *
 * This is the set that makes blame's `boundary` marker meaningful: a
 * COMPLETE repo's root commit is a boundary too (verified), so `boundary`
 * alone says nothing about missing history. A line is only
 * shallow-uncertain when it is a boundary AND its commit is one of these.
 */
export const shallowRoots = async (dir?: string): Promise<Set<string>> => {
  const path = await shallowFilePath(dir);
  if (path === null) return new Set();
  try {
    return new Set(
      readFileSync(path, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    );
  } catch {
    // No `shallow` file — a complete clone, or one that has never fetched.
    return new Set();
  }
};

/** A commit's parent oids, read straight off the object. */
const rawParentsOf = async (
  oid: string,
  runner: GitRunner,
  dir: string | undefined,
): Promise<string[] | null> => {
  const body = await runner.tryRun(inDir(dir, ["cat-file", "-p", oid]));
  if (body === null) return null;
  const parents: string[] = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("parent ")) parents.push(line.slice("parent ".length).trim());
    // The header ends at the first blank line; everything after is the message,
    // which can contain anything including a line starting with "parent ".
    else if (line === "") break;
  }
  return parents;
};

/**
 * Removes from `<dir>/shallow` every root whose parents are ALL present
 * locally — i.e. every entry that is not actually a boundary.
 *
 * git writes a root for each commit where the pack it just received stops,
 * computed against that fetch's own depth window and nothing else. Fetch a
 * stacked PR (whose base branch is another PR's branch) into a clone that
 * already holds the first PR, and the second fetch's window ends ON the first
 * PR's head — so that head is recorded as a root even though its parents are
 * right there. The consequences are silent and severe: `A_HEAD^` stops
 * resolving, and `git show A_HEAD` diffs against the empty tree, so the first
 * PR's last commit suddenly "adds" every file in the repository. Reproduced
 * with two scratch PRs; the first PR's per-commit view stayed broken until it
 * was refreshed.
 *
 * Rewritten through `shallow.lock` — git's OWN lock for this file — so a
 * concurrent fetch (in another purr, say) either waits or fails loudly rather
 * than interleaving with a half-written file. Removing the file entirely when
 * nothing is left is what makes the clone read as complete, which is correct:
 * a repo with no boundaries has none.
 */
export const ungraftReachableRoots = async (
  dir: string | undefined,
  runner: GitRunner = defaultGitRunner,
): Promise<{ removed: number; remaining: number }> => {
  const path = await shallowFilePath(dir);
  const roots = [...(await shallowRoots(dir))];
  if (path === null || roots.length === 0) return { removed: 0, remaining: 0 };
  // Each root's parents, read once and sequentially (a root count is small,
  // but a sequential loop never fans out one git process per root).
  const parentsOf = new Map<string, string[] | null>();
  for (const oid of roots) parentsOf.set(oid, await rawParentsOf(oid, runner, dir));
  const present = await presentObjects(
    roots.flatMap((oid) => parentsOf.get(oid) ?? []),
    runner,
    dir,
  );
  const keep = roots.filter((oid) => {
    const parents = parentsOf.get(oid) ?? null;
    // A real root (no parents at all) stays; so does one whose parents purr
    // genuinely does not have. Unreadable means leave it alone.
    if (parents === null || parents.length === 0) return true;
    return !parents.every((parent) => present.has(parent));
  });
  if (keep.length === roots.length) return { removed: 0, remaining: roots.length };
  const lock = `${path}.lock`;
  try {
    writeFileSync(lock, keep.length > 0 ? `${keep.join("\n")}\n` : "", { flag: "wx" });
  } catch {
    // Somebody else holds git's lock — leave the file alone rather than
    // racing it. The next fetch into this clone runs this again.
    return { removed: 0, remaining: roots.length };
  }
  if (keep.length > 0) renameSync(lock, path);
  else {
    rmSync(lock, { force: true });
    rmSync(path, { force: true });
  }
  return { removed: roots.length - keep.length, remaining: keep.length };
};

/**
 * Whether every fetch into `dir` must carry `--depth`. True for a shallow
 * clone, and ALSO for a freshly `git init`ed one, which is not shallow yet
 * — it is empty — and where a plain fetch of `pull/N/head` would walk all
 * the way to the root commit (design §2 E). False for a complete clone,
 * where a `--depth` fetch would make it shallow (§2 N) — the one direction
 * this predicate exists to prevent.
 *
 * NOT sufficient on its own to choose the depth-limited path. `--depth=k`
 * into an ALREADY shallow repo does not extend it to k, it SHORTENS it to k:
 * verified on a user's own `--depth=10` clone, where purr's `--depth=5` fetch
 * for a 4-commit PR left their `main` with one commit and their own branch tip
 * recorded as a shallow root. So `fetchPullRequest` requires `managed` too —
 * only a clone purr created may be depth-limited by purr.
 */
export const depthLimited = async (dir?: string): Promise<boolean> => {
  if (await isShallowRepository(dir)) return true;
  const fetchHead = await gitOrNull(
    ...inDir(dir, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD"]),
  );
  if (fetchHead?.trim()) return false;
  return ((await gitOrNull(...inDir(dir, ["rev-list", "-n1", "--all"]))) ?? "").trim() === "";
};

/**
 * Where a GitHub git command with no repository of its own starts (a clone
 * being made, reading the user's global config): purr's cache root,
 * canonical, created when missing, or else its nearest existing ancestor.
 * Never the process's working directory, which may lie inside a local
 * provider namespace and would give the command the local policy. The
 * commands that mean the user's working directory (the CLI's repository
 * detection) keep running there.
 */
export const githubGitDir = (): string => {
  let dir = cacheDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // The nearest existing ancestor serves: it is no more inside a namespace.
  }
  for (;;) {
    if (existsSync(dir)) return canonicalPath(dir);
    const parent = dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
};

/**
 * The https URL purr writes into a cache clone's `remote.origin.url`. Its fetches go there with
 * the host's token, so `host` is the account's own, never one read from a PR, a remote or a file.
 */
export const remoteUrlFor = (repo: string, host: string): string => canonicalHttpsUrl(host, repo);

/**
 * Creates the empty bare clone the shallow fast path fetches into — a few
 * milliseconds, where `gh repo clone --bare` is the whole repository.
 *
 * Authentication is supplied per command via `gitAuth` (PURR_GIT_TOKEN + inline
 * credential helper), so cache clones do not store credential helpers in local config.
 * The user's own clones (cwd, saved paths) are never touched.
 */
export const initCacheClone = async (repo: string, dir: string, url: string): Promise<void> => {
  // From GitHub's own directory with an absolute destination, so the launch's
  // git policy follows the clone being made, never the process's working
  // directory. The argv, and any failure's message, are as before.
  const args = ["init", "-q", "--bare", resolve(dir)];
  const { status, stderr } = await runGit(args, undefined, gitEnv(), githubGitDir());
  if (status !== 0) throw new GitError(args, status, stderr);
  await git("-C", dir, "config", "remote.origin.url", url);
};

/**
 * Every git spawn `fetchPullRequest` makes, injectable so a test can assert
 * on the exact argv (the "a complete clone never sees `--depth`" pin, and
 * the presence check's escalation order) without faking git itself.
 */
export interface GitRunner {
  /** `git <args>`; trimmed stdout, rejects on a non-zero exit. */
  run: (args: string[]) => Promise<string>;
  /** `git <args>`; null on a non-zero exit. */
  tryRun: (args: string[]) => Promise<string | null>;
  /** `git <args>` with `input` on stdin; stdout regardless of exit status. */
  runWithInput: (args: string[], input: string, env?: NodeJS.ProcessEnv) => Promise<string>;
}

export const defaultGitRunner: GitRunner = {
  run: (args) => git(...args),
  tryRun: (args) => gitOrNull(...args),
  runWithInput: async (args, input, env) =>
    (await runGit(args, input, { ...gitEnv(), ...env })).stdout,
};

export const createGitRunner = (
  env: NodeJS.ProcessEnv = gitEnv(),
  prefixArgs: string[] = [],
): GitRunner => ({
  run: async (args) => {
    const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
    const { status, stdout, stderr } = await runGit(fullArgs, undefined, env);
    if (status === 0) return stdout.trim();
    if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
    throw new GitError(fullArgs, status, stderr);
  },
  tryRun: async (args) => {
    const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
    const { status, stdout } = await runGit(fullArgs, undefined, env);
    return status === 0 ? stdout.trim() : null;
  },
  runWithInput: async (args, input, extraEnv) => {
    const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
    const { stdout } = await runGit(fullArgs, input, { ...env, ...extraEnv });
    return stdout;
  },
});

export const createAuthGitRunner = (options: {
  account: Account;
  lease?: Lease | null;
  env: NodeJS.ProcessEnv;
  prefixArgs?: string[];
  baseRunner?: GitRunner;
  /** Where its git starts, for commands with no `-C` (`githubGitDir`, say). */
  cwd?: string;
}): GitRunner => {
  const { account, lease, env, prefixArgs = [], baseRunner, cwd } = options;
  const checkCurrency = () => {
    if (lease && !account.isCurrent(lease)) {
      throw new AccountChangedError("account changed before spawn");
    }
  };
  return {
    run: async (args) => {
      checkCurrency();
      const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
      if (baseRunner && baseRunner !== defaultGitRunner) {
        return baseRunner.run(fullArgs);
      }
      const { status, stdout, stderr } = await runGit(fullArgs, undefined, env, cwd);
      if (status === 0) return stdout.trim();
      if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr.trim());
      throw new GitError(fullArgs, status, stderr);
    },
    tryRun: async (args) => {
      checkCurrency();
      const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
      if (baseRunner && baseRunner !== defaultGitRunner) {
        return baseRunner.tryRun(fullArgs);
      }
      const { status, stdout } = await runGit(fullArgs, undefined, env, cwd);
      return status === 0 ? stdout.trim() : null;
    },
    runWithInput: async (args, input, extraEnv) => {
      checkCurrency();
      const fullArgs = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
      if (baseRunner && baseRunner !== defaultGitRunner) {
        return baseRunner.runWithInput(fullArgs, input, extraEnv);
      }
      const { stdout } = await runGit(fullArgs, input, { ...env, ...extraEnv }, cwd);
      return stdout;
    },
  };
};

/** A full-length oid `cat-file --batch-check` reported as a present commit or tag. */
const BATCH_CHECK_PRESENT = /^([0-9a-f]{40}|[0-9a-f]{64}) (?:commit|tag) \d+$/;

/**
 * Which of `oids` the clone actually has, in ONE `cat-file --batch-check`
 * (a `rev-parse` per commit would multiply this by however many commits the
 * PR has — up to GitHub's cap of 250).
 */
const presentObjects = async (
  oids: string[],
  runner: GitRunner,
  dir?: string,
): Promise<Set<string>> => {
  if (oids.length === 0) return new Set();
  const output = await runner.runWithInput(
    inDir(dir, ["cat-file", "--batch-check"]),
    `${oids.join("\n")}\n`,
    { GIT_NO_LAZY_FETCH: "1" },
  );
  const present = new Set<string>();
  for (const line of output.split("\n")) {
    const match = BATCH_CHECK_PRESENT.exec(line.trim());
    if (match?.[1]) present.add(match[1]);
  }
  return present;
};

/**
 * `git rev-list` options for listing a PR's commits in GitHub's order.
 * GitHub orders PR commits as git's default `rev-list` order of `base..head`,
 * oldest first (verified live on PRs with merge commits; `--topo-order` does
 * not match).
 */
const PR_COMMITS_REV_LIST_OPTIONS = ["rev-list", "--reverse"] as const;

const parseRevListCommits = (out: string): { oid: string }[] =>
  out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((oid) => ({ oid }));

/**
 * The commits of `base..head` in GitHub's PR commit order: git's default
 * `rev-list` order of `base..head`, oldest first.
 */
const commitsInRange = async (
  base: string,
  head: string,
  dir?: string,
  runner: GitRunner = defaultGitRunner,
): Promise<{ oid: string }[]> =>
  parseRevListCommits(
    await runner.run(
      inDir(
        dir,
        gitArgv({
          options: PR_COMMITS_REV_LIST_OPTIONS,
          revs: [`${base}..${head}`],
        }),
      ),
    ),
  );

interface UsableCommitsCheck {
  usable: boolean;
  commits: { oid: string }[];
  rawCount: number;
  roots: Set<string>;
}

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
};

/**
 * The shallow branch's presence check (design §3.1 step 4): every PR commit
 * in `rangeBase..head` must be present and not be a shallow root. A root has
 * had its parents grafted away, so `git show <root>` would diff it against
 * an empty tree and silently report every line of every file as added — a
 * wrong diff that looks like a real one, which is exactly why this check
 * exists.
 *
 * This only decides whether the clone is deep enough: every commit GitHub
 * listed is present and not a root, and the walk holds at least `totalCount`
 * non-root commits. A cut graph can make the walk over-count (base commits
 * whose link to the merge base lies past the shallow boundary, or a whole
 * young repo's history), so which list the session trusts is `prCommitsOf`'s
 * call, not this one's.
 */
const usablePrCommits = async (
  rangeBase: string,
  head: string,
  prCommits: readonly { oid: string }[],
  totalCount: number,
  runner: GitRunner,
  dir: string | undefined,
): Promise<UsableCommitsCheck> => {
  const roots = await shallowRoots(dir);
  if (roots.has(head)) return { usable: false, commits: [], rawCount: 0, roots };
  const out = await runner.tryRun(
    inDir(
      dir,
      gitArgv({
        options: PR_COMMITS_REV_LIST_OPTIONS,
        revs: [`${rangeBase}..${head}`],
      }),
    ),
  );
  if (out === null) return { usable: false, commits: [], rawCount: 0, roots };
  const raw = parseRevListCommits(out);
  const nonRoots = raw.filter((commit) => !roots.has(commit.oid));
  const nonRootSet = new Set(nonRoots.map((commit) => commit.oid));
  const listedPresent = prCommits.every((commit) => nonRootSet.has(commit.oid));
  const usable = listedPresent && nonRoots.length >= totalCount;
  return { usable, commits: nonRoots, rawCount: raw.length, roots };
};

/**
 * How many `--deepen` rounds the presence check may take before giving up on
 * a PR whose initial depth was short. Each round is `--deepen=250`, so eight
 * rounds cover 2000 more commits, and a foreground fetch can never turn into
 * an unbounded whole-history download while the user waits. (It used to
 * escalate straight to `--unshallow` on the PR ref, which under
 * `history: never` is precisely the download that policy exists to refuse.)
 */
const MAX_PRESENCE_ROUNDS = 8;
const PRESENCE_ROUND_DEPTH = 250;

/**
 * The session's commit list: `local` (`base..head` from the clone) only when
 * it provably is GitHub's list — exactly `totalCount` commits holding every
 * commit GitHub `listed`. A walk over a cut shallow graph or from a
 * fork-point fallback base can reach base-branch history, so anything else
 * keeps GitHub's `listed` commits.
 */
const prCommitsOf = (
  local: { oid: string }[],
  listed: { oid: string }[],
  totalCount: number,
): { oid: string }[] => {
  if (local.length !== totalCount) return listed;
  const oids = new Set(local.map((commit) => commit.oid));
  return listed.every((commit) => oids.has(commit.oid)) ? local : listed;
};

/** `base..head`'s commits as `usablePrCommits` read them, and the base it read them from. */
interface CheckedCommits {
  rangeBase: string;
  commits: { oid: string }[];
}

/** The range of a depth-limited clone that holds `head`; `mergeBase` is used if it is there too. */
const shallowRange = async (
  { number, commits, totalCommits }: PullRequestRef,
  head: string,
  mergeBase: string | null,
  checked: CheckedCommits | null,
  dir: string | undefined,
  runner: GitRunner,
  prName = `#${number}`,
): Promise<PullRequestRange> => {
  const firstParent = `${commits[0]!.oid}^`;
  let base = "";
  if (mergeBase) {
    if ((await presentObjects([mergeBase], runner, dir)).has(mergeBase)) {
      // The belt that would have caught trusting the base branch's TIP: a base
      // with commits of its own that head does not have is not a merge base,
      // and diffing from it reports work nobody in this PR did.
      //
      // Asked as `merge-base <base> <head>` rather than `--is-ancestor`,
      // because `--is-ancestor` cannot tell "no" from "cannot tell" and on a
      // depth-limited clone the answer is usually the latter: a base fetched by
      // sha at depth 1 is a shallow root with no path to head, so
      // `--is-ancestor` fails for a perfectly correct base. A common ancestor
      // that is NOT the base is decisive — the two are connected and the base
      // genuinely has commits of its own — while no common ancestor at all
      // means the graph is cut here and the only honest answer is to trust
      // GitHub, which computed this on the whole graph.
      const common = (await runner.tryRun(inDir(dir, ["merge-base", mergeBase, head])))?.trim();
      if (common !== undefined && common !== "" && common !== mergeBase) {
        console.error(
          `purr: GitHub's merge base ${mergeBase.slice(0, 10)} is not an ancestor of ${head.slice(0, 10)} for ${prName} (their common ancestor is ${common.slice(0, 10)}) — diffing from the first commit's parent instead`,
        );
      } else {
        base = mergeBase;
      }
    }
  }
  // Last resort: approximate for a PR that merged its base in (it diffs
  // from the fork point, so the base branch's own commits show up as the
  // PR's changes — design §4.3).
  const resolvedBase = base || (await runner.run(inDir(dir, ["rev-parse", firstParent]))).trim();
  const finalRoots = await shallowRoots(dir);
  const rangeCommits =
    checked !== null && checked.rangeBase === resolvedBase
      ? checked.commits
      : (await commitsInRange(resolvedBase, head, dir, runner)).filter(
          (commit) => !finalRoots.has(commit.oid),
        );
  return {
    head,
    base: resolvedBase,
    baseIsMergeBase: base !== "",
    // A widening round above can have completed the clone; report what IS.
    history: await cloneHistoryOf(dir),
    commits: prCommitsOf(rangeCommits, commits, totalCommits ?? commits.length),
  };
};

/**
 * The range as a depth-limited clone has it already, with nothing fetched; null unless it holds
 * the PR's head, GitHub's merge base and every commit between.
 */
const localShallowRange = async (
  pr: PullRequestRef,
  dir: string | undefined,
  runner: GitRunner,
  mergeBase: string | null,
  prName?: string,
): Promise<PullRequestRange | null> => {
  const { headRefOid: head, commits } = pr;
  const [firstCommit] = commits;
  if (!head || !firstCommit) return null;
  const present = await presentObjects([head, ...(mergeBase ? [mergeBase] : [])], runner, dir);
  if (!present.has(head) || (mergeBase && !present.has(mergeBase))) return null;
  const rangeBase = mergeBase ?? `${firstCommit.oid}^`;
  const totalCount = pr.totalCommits ?? commits.length;
  const check = await usablePrCommits(rangeBase, head, commits, totalCount, runner, dir);
  if (!check.usable) return null;
  return shallowRange(
    pr,
    head,
    mergeBase,
    { rangeBase, commits: check.commits },
    dir,
    runner,
    prName,
  );
};

/**
 * The depth-limited fetch (design §3.1). `--depth=<totalCount + 1>` is
 * provably enough for every PR commit AND every PR commit's parent — which
 * includes the fork point and, for a PR that merged its base branch in, the
 * merged-in base tip: a PR's commits are `rev-list base..head`, so every PR
 * commit is within `totalCount - 1` parent steps of head and every parent
 * within `totalCount`, and `--depth=k` includes everything within `k - 1`
 * steps along EVERY parent path.
 *
 * It is also the only safe fetch shape here: a plain fetch of new commits
 * into a shallow clone walks to the root commit, because the protocol
 * excludes only what the client "has" and a shallow have is cut at its root
 * (§2 E).
 *
 * `mergeBase` is GitHub's answer for this PR, resolved by the caller BEFORE
 * the queue lane is taken (it is a network call, and holding a clone's git
 * lock across one would block every other fetch for that repo). It is
 * validated here, once both commits are local: if it is not an ancestor of
 * head, purr diffs from `<firstCommit>^` instead and says so, because a
 * non-ancestor base silently attributes other people's commits to this PR.
 */
const fetchPullRequestShallow = async (
  pr: PullRequestRef,
  dir: string | undefined,
  runner: GitRunner,
  mergeBase: string | null,
  fetchTarget = "origin",
  onSkip?: () => Promise<void>,
  prName?: string,
): Promise<PullRequestRange> => {
  const { number, commits, totalCommits } = pr;
  if (!number) throw new Error("pull request summary missing number");
  const [firstCommit] = commits;
  if (!firstCommit) throw new Error(`pull request #${number} has no commits`);
  const firstParent = `${firstCommit.oid}^`;
  const totalCount = totalCommits ?? commits.length;
  const ref = `pull/${number}/head`;
  const depth = totalCount + 1;
  const local = await localShallowRange(pr, dir, runner, mergeBase, prName);
  if (local) {
    await onSkip?.();
    return local;
  }
  let checked: CheckedCommits | null = null;
  await runner.run(inDir(dir, ["fetch", "--quiet", `--depth=${depth}`, fetchTarget, ref]));
  await ungraftReachableRoots(dir, runner);
  const head = (await runner.run(inDir(dir, ["rev-parse", "FETCH_HEAD"]))).trim();

  let prevRawCount = -1;
  let prevRoots: Set<string> | null = null;
  for (let round = 0; round < MAX_PRESENCE_ROUNDS; round += 1) {
    const mergeBasePresent =
      !!mergeBase && (await presentObjects([mergeBase], runner, dir)).has(mergeBase);
    const rangeBase = mergeBasePresent ? mergeBase : firstParent;
    const check = await usablePrCommits(rangeBase, head, commits, totalCount, runner, dir);
    if (check.usable) {
      checked = { rangeBase, commits: check.commits };
      break;
    }
    if (
      check.roots.size === 0 ||
      (prevRoots !== null &&
        check.rawCount === prevRawCount &&
        sameStringSet(check.roots, prevRoots))
    ) {
      checked = { rangeBase, commits: check.commits };
      break;
    }
    prevRawCount = check.rawCount;
    prevRoots = check.roots;
    await runner.tryRun(
      inDir(dir, ["fetch", "--quiet", `--deepen=${PRESENCE_ROUND_DEPTH}`, fetchTarget, ref]),
    );
    await ungraftReachableRoots(dir, runner);
  }

  // GitHub's merge base can sit outside the depth window; it is one fetch BY
  // SHA away (§2 F/P2).
  if (mergeBase && !(await presentObjects([mergeBase], runner, dir)).has(mergeBase)) {
    await runner.tryRun(inDir(dir, ["fetch", "--quiet", "--depth=1", fetchTarget, mergeBase]));
    await ungraftReachableRoots(dir, runner);
  }
  return shallowRange(pr, head, mergeBase, checked, dir, runner, prName);
};

/**
 * The range as a depth-limited clone has it already, read beside the section that holds the
 * clone. `cut` is the clone's cut from when that section started. Null when the range has to be
 * fetched, or when the cut was written since: a fetch leaves it wrong until
 * `ungraftReachableRoots` has run, even where that ends in the cut it started from. Objects are
 * only ever added. Null too when the read fails: the caller's own turn answers for that.
 */
const rangeBesideAWriter = async (
  pr: PullRequestRef,
  dir: string,
  cut: string,
  mergeBase: string | null,
  runner: GitRunner,
  prName?: string,
): Promise<PullRequestRange | null> => {
  try {
    const range = await localShallowRange(pr, dir, runner, mergeBase, prName);
    return cutStamp(dir) === cut ? range : null;
  } catch {
    return null;
  }
};

const fetchPullRequestFull = async (
  pr: PullRequestRef,
  dir: string | undefined,
  runner: GitRunner,
  fetchTarget = "origin",
  onSkip?: () => Promise<void>,
  forceFetch = false,
): Promise<PullRequestRange> => {
  const { number, baseRefName, commits } = pr;
  if (!number) throw new Error("pull request summary missing number");
  const [firstCommit] = commits;
  if (!firstCommit) throw new Error(`pull request #${number} has no commits`);
  const firstParent = `${firstCommit.oid}^`;
  if (!forceFetch && pr.headRefOid && pr.baseTip) {
    const present = await presentObjects([pr.headRefOid, pr.baseTip], runner, dir);
    if (present.has(pr.headRefOid) && present.has(pr.baseTip)) {
      await onSkip?.();
      const base = await runner.tryRun(
        inDir(dir, gitArgv({ options: ["merge-base"], revs: [pr.baseTip, pr.headRefOid] })),
      );
      const resolvedBase =
        base?.trim() ||
        (await runner.run(
          inDir(dir, gitArgv({ options: ["rev-parse", "--verify"], revs: [firstParent] })),
        ));
      return {
        head: pr.headRefOid,
        base: resolvedBase,
        baseIsMergeBase: !!base?.trim(),
        history: await cloneHistoryOf(dir),
        commits: prCommitsOf(
          await commitsInRange(resolvedBase, pr.headRefOid, dir, runner),
          pr.commits,
          pr.totalCommits ?? pr.commits.length,
        ),
      };
    }
  }
  const baseValid =
    (await runner.tryRun(inDir(dir, ["check-ref-format", "--branch", baseRefName]))) !== null;
  const ref = `pull/${number}/head`;
  const baseRef = `refs/heads/${baseRefName}`;
  const combined =
    baseValid &&
    (await runner.tryRun(inDir(dir, ["fetch", "--quiet", fetchTarget, ref, baseRef]))) !== null;
  const { baseTip } = pr;
  const hasTip = async (): Promise<boolean> =>
    !!baseTip && (await presentObjects([baseTip], runner, dir)).has(baseTip);
  let tipPresent = combined && (await hasTip());
  let head: string;
  let baseFetched: boolean;
  if (tipPresent) {
    head = await runner.run(inDir(dir, ["rev-parse", "FETCH_HEAD"]));
    baseFetched = true;
  } else {
    await runner.run(inDir(dir, ["fetch", "--quiet", fetchTarget, ref]));
    head = await runner.run(inDir(dir, ["rev-parse", "FETCH_HEAD"]));
    // The branch may be gone or rewritten since: the tip GitHub named is asked for by itself.
    if (baseTip && !(await hasTip())) {
      await runner.tryRun(
        inDir(dir, gitArgv({ options: ["fetch", "--quiet", fetchTarget], revs: [baseTip] })),
      );
    }
    tipPresent = await hasTip();
    baseFetched =
      tipPresent ||
      (baseValid &&
        (await runner.tryRun(
          inDir(
            dir,
            gitArgv({
              options: ["fetch", "--quiet", fetchTarget],
              revs: [baseRef],
            }),
          ),
        )) !== null);
  }
  const found = baseFetched
    ? (
        await runner.tryRun(
          inDir(
            dir,
            gitArgv({
              options: ["merge-base"],
              revs: [tipPresent ? baseTip! : "FETCH_HEAD", head],
            }),
          ),
        )
      )?.trim()
    : undefined;
  // The tip GitHub named is lost, and the branch that stood in for it holds the PR already: to
  // diff from there would show nothing.
  const mergeBase = baseTip && !tipPresent && found === head ? undefined : found;
  const resolvedBase =
    mergeBase ||
    (await runner.run(
      inDir(dir, gitArgv({ options: ["rev-parse", "--verify"], revs: [firstParent] })),
    ));
  return {
    head,
    base: resolvedBase,
    baseIsMergeBase: !!mergeBase,
    // Read off the clone, not assumed: this branch also serves a clone the USER
    // made shallow, which purr fetches plainly and never deepens — but whose
    // blame and file history must still be annotated at the boundary.
    history: await cloneHistoryOf(dir),
    commits: prCommitsOf(
      await commitsInRange(resolvedBase, head, dir, runner),
      pr.commits,
      pr.totalCommits ?? pr.commits.length,
    ),
  };
};

/** Everything `fetchPullRequest` needs beyond the PR itself. */
export interface FetchPullRequestOptions {
  /** The clone to fetch into; omit for the process cwd. */
  dir?: string;
  /**
   * Whether `dir` is a clone purr CREATED (`sessions.isManagedCloneDir`).
   * Required for the depth-limited path, and the whole reason it is a separate
   * flag from `depthLimited`: `--depth=k` into an already-shallow repo
   * SHORTENS it to k. A user who cloned with `--depth=50` and reviews from
   * that checkout got their history cut to the size of the PR — so purr only
   * ever depth-limits a directory it made itself. A user's own shallow clone
   * takes the plain fetch below and its blame is annotated, exactly like any
   * other shallow clone purr did not create.
   */
  managed?: boolean;
  touchFetchHead?: (dir: string) => Promise<void>;
  background?: boolean;
  forceFetch?: boolean;
  stillCurrent?: () => boolean;
  runner?: GitRunner;
  queue?: FetchQueue;
  /**
   * How long to wait for the clone's lane before giving up with
   * `LaneBusyError`. Set by the session build, because the thing ahead can be
   * the deepen job's finishing `--unshallow` — one fetch of all the remaining
   * history, minutes to hours on a large repo — and a refresh queued behind
   * that never answered at all.
   *
   * Only ever applies while `laneBusyWhen` (below) says the wait is unbounded
   * by nature; without that predicate this fetch waits forever, which is the
   * right answer when the thing ahead is one deepen step or one other
   * foreground fetch.
   */
  laneTimeoutMs?: number;
  /**
   * Whether the wait for the lane is the UNBOUNDED kind — in practice "this
   * clone's deepen job is in its finishing `--unshallow`". Re-checked while
   * waiting; only then does `laneTimeoutMs` end the wait with `LaneBusyError`.
   *
   * A predicate rather than a flag because the answer changes WHILE a caller
   * waits, and a function rather than a `Deepener` because this module must
   * not know the job exists.
   */
  laneBusyWhen?: () => boolean;
  /**
   * GitHub's merge base for this PR, resolved by the caller (see
   * `github.mergeBaseFor`) — the depth-limited path cannot compute one
   * locally. Only consulted on that path, and validated there before use.
   */
  mergeBase?: string | null;
  /** The PR as a log line names it (default: `#` and its number). */
  prName?: string;
  account: Account;
  lease?: Lease | null;
  effectiveUrl?: string;
  scope?: DisposerScope;
}

/**
 * Fetches the PR head and its base, returning the shas to diff between. Two
 * branches, chosen per call:
 *
 * - **a clone purr did not create, or a complete one** skips the fetch when
 *   both tips are present, otherwise fetches both refs together with the
 *   original two-fetch sequence as fallback. No `--depth` reaches it: into a complete clone that
 *   would make it shallow, and into somebody's own shallow clone it would
 *   truncate their history.
 * - **purr's own cache clone, while depth-limited** takes the shallow path,
 *   with GitHub's merge base (validated as an ancestor of head) as the base.
 *
 * Async, and holding the clone's queue lock across the fetch(es) AND the
 * `rev-parse FETCH_HEAD` that reads their result: a background deepen step
 * writes `FETCH_HEAD` too, and git makes two concurrent fetches in one repo
 * FAIL rather than wait (`shallow.lock`). See `src/fetchQueue.ts`. While the
 * lane is busy, a caller somebody waits for also looks whether the clone holds
 * the PR already, and is answered without its turn if so: a download of the
 * rest of a big repository can hold the lane for minutes. Only a depth-limited
 * clone has such a download, so only there. The lane
 * is asked for before anything awaits, so a fetch requested first is queued
 * first; the `depthLimited` probe runs inside it, re-derived from the clone's
 * own state on every call.
 */
class StaleFetchWork extends Error {}

export function fetchPullRequest(
  pr: PullRequestRef,
  options: FetchPullRequestOptions & { stillCurrent: () => boolean },
): Promise<PullRequestRange | undefined>;
export function fetchPullRequest(
  pr: PullRequestRef,
  options: FetchPullRequestOptions,
): Promise<PullRequestRange>;
export async function fetchPullRequest(
  pr: PullRequestRef,
  {
    dir,
    managed = false,
    touchFetchHead = async (cloneDir) => {
      const now = new Date();
      try {
        await utimes(join(cloneDir, "FETCH_HEAD"), now, now);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    },
    runner = defaultGitRunner,
    background = false,
    forceFetch = false,
    stillCurrent,
    queue = fetchQueue,
    mergeBase = null,
    laneTimeoutMs,
    laneBusyWhen,
    account,
    lease,
    effectiveUrl,
    scope,
    prName,
  }: FetchPullRequestOptions,
): Promise<PullRequestRange | undefined> {
  const cut = dir && managed && !background && !forceFetch ? queue.cutAtStart(dir) : null;
  let turn: "waiting" | "started" | "not needed" = "waiting";
  const queued = queue.runExclusive(
    dir ?? process.cwd(),
    {
      background,
      ...(laneTimeoutMs === undefined ? {} : { timeoutMs: laneTimeoutMs }),
      ...(laneBusyWhen === undefined ? {} : { timeoutWhen: laneBusyWhen }),
      account,
      lease,
    },
    async () => {
      if (turn === "not needed") return undefined;
      turn = "started";
      if (stillCurrent && !stillCurrent()) return undefined;
      let activeLease = lease;
      if (account && activeLease === undefined) {
        try {
          activeLease = await account.lease();
        } catch {
          activeLease = null;
        }
      }
      const cloneDir = dir ?? process.cwd();
      let effectiveRunner = runner;
      let fetchTarget = "origin";

      const rawOrigin = (
        await runner.tryRun(inDir(cloneDir, ["config", "remote.origin.url"]))
      )?.trim();
      const isLocalPathRemote =
        rawOrigin && (rawOrigin.startsWith("/") || rawOrigin.startsWith("file:"));

      if (managed && !isLocalPathRemote) {
        const host = account.host().host;
        const repo =
          (await remoteRepoOf(cloneDir, host)) ?? (pr as PullRequestRef & { repo?: string }).repo;
        if (!repo) {
          throw new Error(`cannot determine repository name for managed clone at ${cloneDir}`);
        }
        const canonicalUrl = canonicalHttpsUrl(host, repo);
        if (!scope) {
          throw new Error("fetchPullRequest requires a runtime scope for purrGitConfig");
        }
        const configPath = await purrGitConfig({ git: runner, scope });
        const auth = gitAuth(activeLease ?? null, canonicalUrl, configPath);
        const unchanged = await verifyUrlUnchanged(canonicalUrl, {
          cwd: cloneDir,
          env: auth.env,
          args: auth.args,
        });
        const finalAuth = unchanged ? auth : gitAuth(null, canonicalUrl, configPath);
        fetchTarget = canonicalUrl;
        effectiveRunner = createAuthGitRunner({
          account,
          lease: unchanged ? activeLease : null,
          env: finalAuth.env,
          prefixArgs: finalAuth.args,
          baseRunner: runner,
        });
      } else if (!managed) {
        const originUrl = effectiveUrl ?? (await resolveEffectiveOriginUrl(cloneDir, runner));
        if (originUrl) {
          const host = account.host().host;
          const repo = await remoteRepoOf(cloneDir, host);
          const hasDisallowed = await hasDisallowedLocalConfig(cloneDir, runner);
          const isCanonicalHttps =
            !hasDisallowed &&
            repo !== null &&
            [`https://${host}/${repo}.git`, `https://${host}/${repo}`]
              .map(withoutDefaultPort)
              .includes(withoutDefaultPort(originUrl));

          if (isCanonicalHttps) {
            if (!scope) {
              throw new Error("fetchPullRequest requires a runtime scope for purrGitConfig");
            }
            const configPath = await purrGitConfig({ git: runner, scope });
            const auth = gitAuth(activeLease ?? null, originUrl, configPath);
            const unchanged = await verifyUrlUnchanged(originUrl, {
              cwd: cloneDir,
              env: auth.env,
              args: auth.args,
            });
            const finalAuth = unchanged ? auth : gitAuth(null, originUrl, configPath);
            fetchTarget = originUrl;
            effectiveRunner = createAuthGitRunner({
              account,
              lease: unchanged ? activeLease : null,
              env: finalAuth.env,
              prefixArgs: finalAuth.args,
              baseRunner: runner,
            });
          }
        }
      }
      if (stillCurrent) {
        const baseRunner = effectiveRunner;
        const check = () => {
          if (!stillCurrent()) throw new StaleFetchWork();
        };
        effectiveRunner = {
          run: (args) => {
            check();
            return baseRunner.run(args);
          },
          tryRun: (args) => {
            check();
            return baseRunner.tryRun(args);
          },
          runWithInput: (args, input, env) => {
            check();
            return baseRunner.runWithInput(args, input, env);
          },
        };
      }
      const onSkip = managed && dir ? () => touchFetchHead(dir) : undefined;
      return managed && (await depthLimited(dir))
        ? fetchPullRequestShallow(pr, dir, effectiveRunner, mergeBase, fetchTarget, onSkip, prName)
        : fetchPullRequestFull(pr, dir, effectiveRunner, fetchTarget, onSkip, forceFetch);
    },
  );
  const fetched = queued.catch((error: unknown) => {
    if (error instanceof StaleFetchWork) return undefined;
    throw error;
  });
  if (!dir || cut === null) return fetched;
  // Whichever answers first: its turn, or the read beside the section it waits for.
  const local = await Promise.race([
    rangeBesideAWriter(pr, dir, cut, mergeBase, runner, prName),
    fetched.then(
      () => null,
      () => null,
    ),
  ]);
  const allowed = !account || !lease || account.isCurrent(lease);
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- set by the queued section
  if (!local || !allowed || turn !== "waiting") return fetched;
  turn = "not needed";
  if (stillCurrent && !stillCurrent()) return undefined;
  await touchFetchHead(dir);
  return local;
}

/** `mergeBaseOf` where null says that there is none; rejects when git did not say. */
export const mergeBaseChecked = async (
  a: string,
  b: string,
  dir?: string,
): Promise<string | null> => {
  const { status, stdout, stderr } = await runGit(inDir(dir, ["merge-base", a, b]));
  if (status === 0) return stdout.trim();
  if (status === 1 && stderr === "") return null;
  throw new Error(`git merge-base failed for ${a} and ${b}`);
};

/**
 * The best common ancestor of two revs, or null when either is unknown
 * locally (the force-push case: the reviewed commit's object may be gone) or
 * they share no history at all.
 */
export const mergeBaseOf = async (a: string, b: string, dir?: string): Promise<string | null> =>
  (await gitOrNull(...inDir(dir, ["merge-base", a, b])))?.trim() || null;

/**
 * The commits of `oids` no other one of them descends from, newest committer
 * date first — the tips of the chains they lie on. Null when git fails.
 */
export const independentTips = async (
  oids: readonly string[],
  dir?: string,
): Promise<string[] | null> => {
  if (oids.length === 0) return [];
  const out = await gitOrNull(...inDir(dir, ["merge-base", "--independent", ...oids]));
  if (out === null) return null;
  const tips = out.split("\n").filter(Boolean);
  if (tips.length < 2) return tips;
  const ordered = await gitOrNull(...inDir(dir, ["rev-list", "--no-walk", ...tips]));
  return ordered === null ? null : ordered.split("\n").filter(Boolean);
};

/** One commit of `chainLog`: its parents, author, and full raw message. */
export interface LoggedCommit {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  message: string;
}

/** The commits of `exclude..tip`, oldest first (topological). Null when git fails. */
export const chainLog = async (
  exclude: string,
  tip: string,
  dir?: string,
): Promise<LoggedCommit[] | null> => {
  const out = await gitOrNull(
    ...inDir(
      dir,
      gitArgv({
        pins: LOG_PINS,
        options: ["log", "--reverse", "--topo-order", "--format=%H%x00%P%x00%an%x00%ae%x00%B%x00"],
        revs: [`${exclude}..${tip}`],
      }),
    ),
  );
  if (out === null) return null;
  if (out.trim() === "") return [];
  const tokens = out.split("\0");
  if (tokens[tokens.length - 1] === "\n" || tokens[tokens.length - 1] === "") {
    tokens.pop();
  }
  // Git's formatter stops at NUL, so commit content cannot inject extra fields;
  // the % 5 framing and oid validation only guard against git misbehaving.
  if (tokens.length % 5 !== 0) return null;
  const OID_RE = /^[0-9a-f]{40}$/;
  const commits: LoggedCommit[] = [];
  for (let i = 0; i < tokens.length; i += 5) {
    const rawOid = tokens[i]!.replace(/^\n/, "");
    if (!OID_RE.test(rawOid)) return null;
    const rawParents = tokens[i + 1]!;
    const parentList = rawParents ? rawParents.split(" ") : [];
    for (const p of parentList) {
      if (!OID_RE.test(p)) return null;
    }
    const authorName = tokens[i + 2] ?? "";
    const authorEmail = tokens[i + 3] ?? "";
    const message = tokens[i + 4] ?? "";
    commits.push({
      oid: rawOid,
      parents: parentList,
      authorName,
      authorEmail,
      message,
    });
  }
  return commits;
};

/**
 * Every non-merge commit of `base..tip` keyed to its stable patch id: the
 * same change applied on another base keeps its id. Null when git fails.
 */
export const patchIds = async (
  base: string,
  tip: string,
  dir?: string,
): Promise<Map<string, string> | null> => {
  try {
    const log = await runGit(
      inDir(
        dir,
        gitArgv({
          pins: [...COMPARE_PINS, ...PATCH_PINS, ...LOG_PINS],
          options: [
            "log",
            "-p",
            "-U3",
            // A binary patch's `index` line names its blobs; abbreviated, the
            // patch id would follow `core.abbrev`.
            "--full-index",
            "--no-merges",
            "--no-color",
            ...NO_DRIVERS,
            ...COMPARE_OPTIONS,
            ...PATCH_OPTIONS,
            "--format=commit %H",
          ],
          revs: [`${base}..${tip}`],
        }),
      ),
    );
    if (log.status !== 0) return null;
    if (log.stdout.trim() === "") return new Map();
    const ids = await runGit(inDir(dir, ["patch-id", "--stable"]), log.stdout);
    if (ids.status !== 0) return null;
    const out = new Map<string, string>();
    for (const line of ids.stdout.split("\n")) {
      const [pid, oid] = line.split(" ");
      if (pid && oid) out.set(oid, pid);
    }
    return out;
  } catch (error) {
    // Asked again it would be too large again: its commits have none.
    return error instanceof OutputTooLargeError ? new Map() : null;
  }
};

/** One `range-diff -s` line: old oid, relation, new oid (dashes for a side with none), then the subject, which an empty message leaves out. */
const RANGE_DIFF_LINE =
  /^\s*(?:\d+|-):\s+([0-9a-f]{40}(?:[0-9a-f]{24})?|-+)\s+([=!<>])\s+(?:\d+|-):\s+([0-9a-f]{40}(?:[0-9a-f]{24})?|-+)(?:\s|$)/;

/**
 * `git range-diff`'s pairing of `oldBase..oldTip` with `base..head`: old oid
 * to new oid for every commit it calls equal or changed. The creation factor
 * of 80 is deliberately permissive — a pair only re-anchors a record, and its
 * lines still carry only where their bytes match. Null when git fails.
 */
export const rangeDiffPairs = async (
  oldBase: string,
  oldTip: string,
  base: string,
  head: string,
  dir?: string,
): Promise<Map<string, string> | null> => {
  const out = await gitOrNull(
    ...inDir(dir, [
      ...COMPARE_PINS,
      ...PATCH_PINS,
      ...LOG_PINS,
      "range-diff",
      "--creation-factor=80",
      "--no-color",
      `--abbrev=${head.length}`,
      "--no-notes",
      "-s",
      `${oldBase}..${oldTip}`,
      `${base}..${head}`,
    ]),
  );
  if (out === null) return null;
  const pairs = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = RANGE_DIFF_LINE.exec(line);
    if (!m || (m[2] !== "=" && m[2] !== "!")) continue;
    if (m[1]!.startsWith("-") || m[3]!.startsWith("-")) continue;
    pairs.set(m[1]!, m[3]!);
  }
  return pairs;
};

/** `git rev-parse --short` for a rev, or null when the rev is unknown locally. */
export const shortOid = async (rev: string, dir?: string): Promise<string | null> =>
  (await gitOrNull(...inDir(dir, ["rev-parse", "--short", rev])))?.trim() || null;

/** The tree oid of a commit, or null when it is unknown locally. */
export const treeOf = async (rev: string, dir?: string): Promise<string | null> =>
  (await gitOrNull(...inDir(dir, ["rev-parse", `${rev}^{tree}`])))?.trim() || null;

const BLOB_OID_RE = /^[0-9a-f]{40}$/;

/**
 * Resolves the blob oid for a path at a revision, or ABSENT_BLOB when absent.
 * `path` must be canonical (as git prints it: no leading `./`, no trailing `/`),
 * because this single lookup compares byte-exact while the batch normalises;
 * every caller passes paths from git output or requireKnownPath.
 */
export const blobAt = async (rev: string, path: string, dir?: string): Promise<string> =>
  (await blobAtChecked(rev, path, dir)) ?? ABSENT_BLOB;

/** `blobAt`, or null when git did not say. */
const blobAtChecked = async (rev: string, path: string, dir?: string): Promise<string | null> => {
  const entries = await lsTree(rev, path, dir, false);
  return entries === null ? null : (lsTreeBlob(entries, path, false)?.oid ?? ABSENT_BLOB);
};

/** What `ls-tree` says of `path` at `rev`, nothing for one that is not there; null when it fails. */
const lsTree = (
  rev: string,
  path: string,
  dir: string | undefined,
  long: boolean,
): Promise<string | null> =>
  gitOrNull(
    ...inDir(
      dir,
      gitArgv({
        options: ["ls-tree", "-z", "--full-tree", ...(long ? ["-l"] : [])],
        revs: [rev],
        paths: [path],
      }),
    ),
  );

/**
 * `path`'s blob at `rev` by one `ls-tree` (`blobAt`'s rules), with its size
 * when `long` (`ls-tree -l` prints it, so the size costs no other git): null
 * when absent or not a blob.
 */
const lsTreeBlob = (
  result: string,
  path: string,
  long: boolean,
): { oid: string; size: number } | null => {
  const entries = result.split("\0");
  if (entries.length !== 2 || entries[1] !== "") return null;
  const entry = entries[0]!;
  const tab = entry.indexOf("\t");
  if (tab === -1) return null;
  if (entry.slice(tab + 1) !== path) return null;
  // `-l` right-aligns the size after the oid with spaces.
  const parts = entry.slice(0, tab).split(/ +/);
  if (parts.length !== (long ? 4 : 3)) return null;
  const [_mode, type, oid, rawSize] = parts;
  if (type !== "blob" || !BLOB_OID_RE.test(oid!)) return null;
  const size = long ? Number(rawSize) : Number.NaN;
  if (long && !Number.isSafeInteger(size)) return null;
  return { oid: oid!, size };
};

/**
 * cat-file's batch input is newline-delimited and it strips a trailing CR,
 * so a path containing either can't go through it.
 */
const breaksBatchLine = (path: string): boolean => path.includes("\n") || path.includes("\r");

/**
 * Blob shas for many paths at one revision. One `cat-file --batch-check` beats a
 * `rev-parse` per file — a 50-commit PR would otherwise spawn hundreds of gits.
 * Missing paths (deleted at this revision) come back as ABSENT_BLOB. Rejects
 * when git fails.
 *
 * paths must be canonical; see blobAt.
 */
export const blobsAt = async (
  rev: string,
  paths: string[],
  dir?: string,
  runner: GitRunner = defaultGitRunner,
): Promise<BlobMap> => {
  const result = await blobsAtChecked(rev, paths, dir, runner);
  if (result === null) {
    throw new Error(`failed to resolve blobs for ${rev}`);
  }
  return result;
};

/**
 * Resolves blob oids for paths at a revision, or null when the lookup itself
 * failed — git did not run, exited non-zero, or answered fewer lines than it
 * was asked — rather than a map that reads every path as absent. For callers
 * that cache the answer. Paths without newlines or CRs run through
 * `cat-file --batch-check`, and the rest resolve individually.
 *
 * paths must be canonical; see blobAt.
 */
export const blobsAtChecked = async (
  rev: string,
  paths: string[],
  dir?: string,
  runner: GitRunner = defaultGitRunner,
): Promise<BlobMap | null> => {
  if (paths.length === 0) return {};
  const batchPaths: string[] = [];
  const singlePaths: string[] = [];
  for (const path of paths) {
    if (breaksBatchLine(path)) singlePaths.push(path);
    else batchPaths.push(path);
  }

  try {
    const batchPromise: Promise<BlobMap | null> =
      batchPaths.length === 0
        ? Promise.resolve({})
        : (async () => {
            const args = inDir(dir, ["cat-file", "--batch-check=%(objectname) %(objecttype)"]);
            const query = blobsQuery(rev, batchPaths);
            // cat-file --batch-check exits 0 for missing objects, and a failing git prints nothing, which parseBlobs's line-count check already turns into null.
            const stdout = await runner.runWithInput(args, query);
            return parseBlobs(batchPaths, stdout);
          })();

    const singlePromise: Promise<BlobMap | null> =
      singlePaths.length === 0
        ? Promise.resolve({})
        : (async () => {
            const blobs = await mapBounded(singlePaths, 8, (path) => blobAtChecked(rev, path, dir));
            if (blobs.includes(null)) return null;
            return Object.fromEntries(
              singlePaths.map((path, nth) => [path, blobs[nth] ?? ABSENT_BLOB]),
            );
          })();

    const [batchMap, singleMap] = await Promise.all([batchPromise, singlePromise]);
    if (!batchMap || !singleMap) return null;
    return Object.fromEntries(paths.map((p) => [p, batchMap[p] ?? singleMap[p] ?? ABSENT_BLOB]));
  } catch {
    return null;
  }
};

const blobsQuery = (rev: string, paths: string[]): string =>
  `${paths.map((path) => `${rev}:${path}`).join("\n")}\n`;

const BATCH_BLOB_RE = /^([0-9a-f]{40}) blob$/;

// Rejects a truncated batch (fewer answer lines than queried paths).
const parseBlobs = (paths: string[], stdout: string): BlobMap | null => {
  const lines = stdout.split("\n").filter(Boolean);
  if (lines.length !== paths.length) return null;
  return Object.fromEntries(
    paths.map((path, index) => {
      const line = (lines[index] ?? "").replace(/\r$/, "");
      const match = BATCH_BLOB_RE.exec(line);
      return [path, match ? match[1]! : ABSENT_BLOB];
    }),
  );
};

export type ModeMap = Record<string, string>;

const parseModes = (stdout: string): ModeMap => {
  const result: ModeMap = Object.create(null);
  if (!stdout) return result;
  const entries = stdout.split("\0");
  for (const entry of entries) {
    if (!entry) continue;
    const tabIndex = entry.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = entry.slice(0, tabIndex);
    const path = entry.slice(tabIndex + 1);
    const spaceIndex = meta.indexOf(" ");
    if (spaceIndex === -1) continue;
    const mode = meta.slice(0, spaceIndex);
    result[path] = mode;
  }
  return result;
};

/**
 * File modes for paths at one revision using `git ls-tree -z <rev> -- <paths...>`.
 * Returns null when git errors or exits non-zero.
 */
export const modesAt = async (
  rev: string,
  paths: string[],
  dir?: string,
): Promise<ModeMap | null> => {
  if (paths.length === 0) return Object.create(null);
  try {
    const { status, stdout } = await runGit(
      inDir(
        dir,
        gitArgv({
          options: ["ls-tree", "-z"],
          revs: [rev],
          paths,
        }),
      ),
    );
    if (status !== 0) return null;
    return parseModes(stdout);
  } catch {
    return null;
  }
};

/**
 * Parents of many commits in one spawn (`rev-list --no-walk=unsorted
 * --parents --stdin`). A shallow boundary prints no parents, like a root.
 * rev-list refuses the whole batch when one oid is unknown, so a failed batch
 * falls back to one call per oid; oids git doesn't have are left out.
 */
export const parentsOf = async (
  oids: readonly string[],
  dir?: string,
): Promise<Map<string, string[]>> => {
  const result = new Map<string, string[]>();
  if (oids.length === 0) return result;
  const read = async (input: readonly string[]): Promise<string | null> => {
    const run = await runGit(
      inDir(dir, ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"]),
      `${input.join("\n")}\n`,
    );
    return run.status === 0 ? run.stdout : null;
  };
  const parse = (stdout: string): void => {
    for (const line of stdout.split("\n")) {
      const [oid, ...parents] = line.trim().split(/\s+/).filter(Boolean);
      if (oid !== undefined && /^[0-9a-f]{40}$/.test(oid)) result.set(oid, parents);
    }
  };
  const batch = await read(oids);
  if (batch !== null) parse(batch);
  else for (const oid of oids) parse((await read([oid])) ?? "");
  return result;
};

/** `rev` as a commit oid, else as any object oid; null when the clone can't resolve it. */
export const resolveRev = async (rev: string, dir?: string): Promise<string | null> =>
  (
    await gitOrNull(...inDir(dir, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]))
  )?.trim() ??
  (await gitOrNull(...inDir(dir, ["rev-parse", "--verify", "--end-of-options", rev])))?.trim() ??
  null;

/** A blob's content, by oid; rejects when git cannot read it. */
export const blobContent = (oid: string, dir?: string): Promise<string> =>
  gitText(inDir(dir, ["cat-file", "blob", oid]));

/** A blob's content, by oid, or null when git cannot read it. */
export const blobContentOrNull = (oid: string, dir?: string): Promise<string | null> =>
  gitOrNull(...inDir(dir, ["cat-file", "blob", oid]));

// Fields are joined with \x00 rather than newlines, since the body (%b) can
// itself span multiple lines. Body (%b) is kept last.
const COMMIT_META_FORMAT = "%H%x00%h%x00%an%x00%aI%x00%P%x00%s%x00%b";

export const commitMeta = async (sha: string, dir?: string): Promise<CommitMeta> => {
  const [oid, short, author, date, parents, subject, ...rest] = (
    await git(
      ...inDir(
        dir,
        gitArgv({
          pins: LOG_PINS,
          options: ["show", "--no-patch", `--format=${COMMIT_META_FORMAT}`],
          revs: [sha],
        }),
      ),
    )
  ).split("\0");
  if (oid === undefined || short === undefined || author === undefined || date === undefined) {
    throw new Error(`malformed git show output for ${sha}`);
  }
  return {
    oid,
    short,
    author,
    date,
    parents: (parents ?? "").split(/\s+/).filter(Boolean),
    subject: subject ?? "",
    body: rest.join("\0").trim(),
  };
};

export const commitParents = async (sha: string, dir?: string): Promise<string[]> => {
  const raw = (
    await gitOrNull(
      ...inDir(
        dir,
        gitArgv({
          pins: LOG_PINS,
          options: ["show", "-s", "--format=%P"],
          revs: [sha],
        }),
      ),
    )
  )?.trim();
  return raw ? raw.split(/\s+/).filter(Boolean) : [];
};

export { EMPTY_TREE_SHA };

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
export const parseNameStatus = (raw: string): FileChange[] => {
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
export const filesInCommit = async (sha: string, dir?: string): Promise<FileChange[]> =>
  parseNameStatus(
    await git(
      ...inDir(
        dir,
        gitArgv({
          pins: [...COMPARE_PINS, ...LOG_PINS],
          options: [
            "show",
            "--first-parent",
            "--format=",
            "--name-status",
            "-z",
            "-M",
            ...NO_DRIVERS,
            ...COMPARE_OPTIONS,
          ],
          revs: [sha],
        }),
      ),
    ),
  );

/**
 * Name-status of many commits against the parent given for each, in one
 * `git diff-tree --stdin` spawn: a `{ oid, parent }` pair is diffed
 * parent → oid, and a pair with `parent: null` (a genuine root) against the
 * empty tree. Output is `<oid>\0` followed by that commit's entries, for each
 * commit whose delta is non-empty, so a commit with no changes is absent.
 * Throws when git fails (the caller's build is then not cached).
 */
export const firstParentDeltas = async (
  pairs: readonly { oid: string; parent: string | null }[],
  dir?: string,
): Promise<Map<string, FileChange[]>> => {
  const result = new Map<string, FileChange[]>();
  if (pairs.length === 0) return result;
  const input = pairs
    .map((p) => (p.parent !== null ? `${p.oid} ${p.parent}\n` : `${p.oid}\n`))
    .join("");
  const run = await runGit(
    inDir(dir, [
      ...COMPARE_PINS,
      "diff-tree",
      "--stdin",
      "-r",
      "-M",
      "-z",
      "--name-status",
      "--root",
      ...COMPARE_OPTIONS,
    ]),
    input,
  );
  if (run.status !== 0) {
    throw new Error(
      run.stderr ? run.stderr.trim() : `git diff-tree failed with status ${String(run.status)}`,
    );
  }
  const tokens = run.stdout.split("\0").filter((token) => token !== "");
  let currentFiles: FileChange[] | undefined;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[0-9a-f]{40}$/.test(token)) {
      currentFiles = [];
      result.set(token, currentFiles);
      index++;
      continue;
    }
    const code = token[0];
    if (code === undefined) throw new Error("malformed git name-status output");
    const isRename = code === "R" || code === "C";
    const oldPath = tokens[index + 1];
    const path = isRename ? tokens[index + 2] : oldPath;
    if (oldPath === undefined || path === undefined || !currentFiles) {
      throw new Error("malformed git name-status output");
    }
    currentFiles.push({ status: STATUS_NAMES[code] ?? "modified", oldPath, path });
    index += isRename ? 3 : 2;
  }
  return result;
};

/** `git diff`'s arguments for a list of the files `base..head` changes, renames followed. */
const fileListArgs = (
  kind: "--name-status" | "--numstat",
  base: string,
  head: string,
  renames: readonly string[] = ["-M"],
): string[] =>
  gitArgv({
    pins: COMPARE_PINS,
    options: ["diff", kind, "-z", ...renames, ...NO_DRIVERS, ...COMPARE_OPTIONS],
    revs: [base, head],
  });

/** Files in the cumulative base..head range. */
export const filesInRange = async (
  base: string,
  head: string,
  dir?: string,
): Promise<FileChange[]> =>
  parseNameStatus(await git(...inDir(dir, fileListArgs("--name-status", base, head))));

/** The files `a..b` changes, renames followed. Null when git fails or its output is malformed. */
export const nameStatus = async (
  a: string,
  b: string,
  dir?: string,
): Promise<FileChange[] | null> => {
  const out = await gitOrNull(...inDir(dir, fileListArgs("--name-status", a, b)));
  if (out === null) return null;
  try {
    return parseNameStatus(out);
  } catch {
    return null;
  }
};

/** One file's line-level churn, from `git diff --numstat`. */
export interface FileNumstat {
  path: string;
  additions: number;
  deletions: number;
  /** Git tells no line of it. */
  binary?: true;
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
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entry);
    if (!match) throw new Error("malformed git numstat output");
    const additions = match[1] === "-" ? 0 : Number(match[1]);
    const deletions = match[2] === "-" ? 0 : Number(match[2]);
    const binary = match[1] === "-" ? { binary: true as const } : {};
    const inlinePath = match[3] ?? "";
    if (inlinePath === "") {
      const path = tokens[index + 2];
      if (path === undefined) throw new Error("malformed git numstat rename output");
      files.push({ path, additions, deletions, ...binary });
      index += 3;
    } else {
      files.push({ path: inlinePath, additions, deletions, ...binary });
      index += 1;
    }
  }
  return files;
};

/** Per-file line churn for the cumulative base..head range. */
export const numstatInRange = async (
  base: string,
  head: string,
  dir?: string,
): Promise<FileNumstat[]> =>
  parseNumstat(await git(...inDir(dir, fileListArgs("--numstat", base, head))));

/** A file of a change, with how many lines it adds and removes; null for a binary one. */
export interface FileChurn extends FileChange {
  lines: { additions: number; deletions: number } | null;
}

/** The files `base..head` changes, read as `churnInRange` reads them. */
export const filesWithin = async (
  base: string,
  head: string,
  options: WalkOptions,
): Promise<FileChange[]> =>
  parseNameStatus(
    await walkText(fileListArgs("--name-status", base, head), [base, head], MAX_BUFFER, options),
  );

/**
 * Where each file that `base..head` changes is after it. As `filesWithin`, but a file that moved is
 * found although another has its name by now (`-B`): git then lists both, `modified` under the old
 * name and `copied` to the new one. It does so only where it takes the other for a rewrite, by how
 * little they share, and never for files under 400 bytes (`copiesWithin` for the rest).
 */
export const movesWithin = async (
  base: string,
  head: string,
  options: WalkOptions,
): Promise<FileChange[]> => {
  const args = fileListArgs("--name-status", base, head, ["-M", "-B"]);
  return parseNameStatus(await walkText(args, [base, head], MAX_BUFFER, options));
};

/** As `filesWithin`, with each added file that is like one also changed as `copied` from that. */
export const copiesWithin = async (
  base: string,
  head: string,
  options: WalkOptions,
): Promise<FileChange[]> => {
  const args = fileListArgs("--name-status", base, head, ["-C"]);
  return parseNameStatus(await walkText(args, [base, head], MAX_BUFFER, options));
};

/**
 * Who wrote each of `commits` and its message, in their order; at most `maxBytes` of them all. Reads
 * no diff, stops with `signal` and fetches nothing: a commit the clone lacks is
 * `RevisionMissingError`.
 */
export const commitTexts = async (
  commits: readonly string[],
  maxBytes: number,
  options: WalkOptions,
): Promise<{ oid: string; author: string; message: string }[]> => {
  if (commits.length === 0) return [];
  const args = gitArgv({
    pins: LOG_PINS,
    options: ["log", "--no-walk=unsorted", "--format=%H%x00%an%x00%B%x00"],
    revs: commits,
  });
  const fields = (await walkText(args, commits, maxBytes, options)).split("\0");
  // Git's formatter stops at NUL, so no message can add a field.
  return Array.from({ length: Math.floor(fields.length / 3) }, (_, index) => {
    const [oid = "", author = "", message = ""] = fields.slice(index * 3, index * 3 + 3);
    return { oid: oid.trim(), author, message };
  });
};

/**
 * The files `base..head` changes and how much, `filesInRange` and `numstatInRange` in one. Stops
 * with `signal`, and fetches nothing: a revision the clone lacks is `RevisionMissingError`.
 */
export const churnInRange = async (
  base: string,
  head: string,
  options: WalkOptions,
): Promise<FileChurn[]> => {
  const read = (kind: "--name-status" | "--numstat"): Promise<string> =>
    walkText(fileListArgs(kind, base, head), [base, head], MAX_BUFFER, options);
  const [names, numstat] = await Promise.all([read("--name-status"), read("--numstat")]);
  const churn = new Map(parseNumstat(numstat).map((file) => [file.path, file]));
  return parseNameStatus(names).map((file) => {
    const { additions = 0, deletions = 0, binary = false } = churn.get(file.path) ?? {};
    return { ...file, lines: binary ? null : { additions, deletions } };
  });
};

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
export const checkAttrGenerated = async (
  rev: string,
  paths: string[],
  dir?: string,
): Promise<Record<string, boolean | undefined>> =>
  paths.length === 0
    ? Object.create(null)
    : parseGeneratedAttrs(await gitText(inDir(dir, checkAttrArgs(rev)), checkAttrInput(paths)));

const checkAttrArgs = (rev: string): string[] => [
  "check-attr",
  "--stdin",
  "-z",
  "--source",
  rev,
  "linguist-generated",
];

const checkAttrInput = (paths: string[]): string => paths.map((path) => `${path}\0`).join("");

const parseGeneratedAttrs = (stdout: string): Record<string, boolean | undefined> => {
  // Only the trailing empty token (from the final `\0`) is structural; an
  // interior empty token is a legitimate empty attribute *value* (`attr=`)
  // and must be kept, or every triplet after it shifts by one.
  const tokens = stdout.split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();
  const values: Record<string, boolean | undefined> = Object.create(null);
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
 * cumulative range. A failed diff reads as empty — use `rawDiffOrNull` to
 * tell the two apart.
 */
/** `git diff`'s arguments for `options`, and those of its root-commit fallback (see `rawDiffOrNull`). */
export const rawDiffArgs = ({
  base,
  head,
  commit,
  range,
  path,
  paths,
  oldPath,
  context = 3,
  renames = true,
}: RawDiffOptions): { args: string[]; rootArgs: string[] | null } => {
  const span = range
    ? [range.exclusiveFrom ? range.from : `${range.from}^`, range.to]
    : commit
      ? [`${commit}^`, commit]
      : [base, head];
  // `--full-index`: each file's `index` line names both blobs in full (see `parseDiff`).
  const flags = [
    "diff",
    `--unified=${context}`,
    renames ? "-M" : "--no-renames",
    "--no-color",
    "--full-index",
    ...NO_DRIVERS,
    ...COMPARE_OPTIONS,
    ...PATCH_OPTIONS,
  ];
  const pins = [...COMPARE_PINS, ...PATCH_PINS];
  const callerPaths =
    paths ?? (path ? (oldPath && oldPath !== path ? [oldPath, path] : [path]) : []);
  return {
    args: gitArgv({
      pins,
      options: flags,
      revs: span,
      paths: callerPaths,
    }),
    rootArgs: commit
      ? gitArgv({
          pins,
          options: flags,
          revs: [EMPTY_TREE_SHA, commit],
          paths: callerPaths,
        })
      : null,
  };
};

/** Raw unified diff text, or null when git failed (as opposed to succeeding with no changes). */
export const rawDiffOrNull = async (options: RawDiffOptions): Promise<string | null> => {
  const { dir, commit } = options;
  const { args, rootArgs } = rawDiffArgs(options);
  const diffOutput = await gitOrNull(...inDir(dir, args));
  if (diffOutput !== null) return diffOutput;
  if (commit && rootArgs) {
    // Lazy fallback for a root commit: only if diffing against `${commit}^`
    // failed, and `commit` exists with no parents.
    const parents = await gitOrNull(
      ...inDir(
        dir,
        gitArgv({ pins: LOG_PINS, options: ["show", "-s", "--format=%P"], revs: [commit] }),
      ),
    );
    if (parents !== null && parents.trim() === "") {
      return gitOrNull(...inDir(dir, rootArgs));
    }
  }
  return null;
};

/**
 * The changed regions of a unified diff, from its hunk headers alone. With
 * `-U0` every hunk is exactly one changed region and everything between
 * hunks is unchanged — which is all a line map needs. Pure; exported for
 * direct unit-testing.
 */
export const parseHunkRanges = (text: string): LineMapHunk[] => {
  const hunks: LineMapHunk[] = [];
  for (const line of text.split("\n")) {
    const header = parseHunkHeader(line);
    if (!header) continue;
    hunks.push({
      fromStart: header.oldStart,
      fromCount: header.oldCount,
      toStart: header.newStart,
      toCount: header.newCount,
    });
  }
  return hunks;
};

/**
 * The map two DIFFERENT blobs' `-U0` diff text yields. Fails CLOSED: git
 * printing no hunks for blobs that differ means it did not diff them as text
 * (an external diff driver's output, a "Binary files differ" line, …) — that
 * is `absent`, never the identity map an empty hunk list would otherwise read
 * as. Pure; exported for direct unit-testing.
 */
export const lineMapFromDiff = (text: string): LineMapPayload => {
  const hunks = parseHunkRanges(text);
  return hunks.length === 0 ? { status: "absent", hunks: [] } : { status: "mapped", hunks };
};

/**
 * The one `git diff` a blob pair's line map reads: `--numstat` first, whose
 * `-\t-\t` is git's own binary verdict, then the `-U0` patch. One process
 * answers both.
 */
const lineMapDiffArgs = (fromBlob: string, toBlob: string, forcedText: boolean): string[] =>
  gitArgv({
    pins: [...COMPARE_PINS, ...PATCH_PINS],
    options: [
      "diff",
      "--numstat",
      "--patch",
      "-U0",
      "--no-color",
      ...NO_DRIVERS,
      ...COMPARE_OPTIONS,
      ...PATCH_OPTIONS,
      ...(forcedText ? ["--text"] : []),
    ],
    revs: [fromBlob, toBlob],
  });

/**
 * The line map a `lineMapDiffArgs` answer yields. Git's binary verdict counts
 * only when no `diff` attribute forces text (numstat prints `-\t-` for a
 * binary pair even under `--text`).
 */
const lineMapFromBlobDiff = (text: string, forcedText: boolean): LineMapPayload =>
  !forcedText && text.startsWith("-\t-\t")
    ? { status: "absent", hunks: [] }
    : lineMapFromDiff(text);

/**
 * How the lines of `fromRev:fromPath` correspond to those of `toRev:toPath`:
 * identical blobs (`same`), a side with no such file (`absent`), or the
 * `-U0` changed regions between the two blobs (`mapped`). Diffing the two
 * BLOBS directly (not the revs) keeps this independent of every other file
 * and rename-proof: a renamed file's two paths are just two blob lookups.
 * Unchanged lines are, by construction, byte-identical on both sides, which
 * is what makes a mapped line safe to hang a review thread on.
 *
 * The diff must be git's own line diff of the raw bytes, so every knob that
 * could substitute something else is pinned off: `--no-ext-diff` (a
 * `diff.external` in the user's gitconfig would print its own format, or
 * nothing), `--no-textconv` (a textconv driver would number the CONVERTED
 * text), and `--text` ONLY where a `diff` attribute declares the file text (a
 * blob with a NUL byte is "binary" to git and prints no hunks, while the
 * path-level diff the pane shows honours the attribute and has real ones).
 * A pair git itself calls binary, with no such attribute, is `absent` — the
 * diff of a PNG has no meaningful line map — and `lineMapFromDiff` fails
 * closed on any remaining "no hunks" output rather than mapping every line to
 * itself.
 */
/**
 * How lines between two blobs correspond to each other: identical blobs
 * (`same`), a side with no such file (`absent`), or `-U0` changed regions (`mapped`).
 */
export const lineMapBlobs = async (
  fromBlob: string,
  toBlob: string,
  dir?: string,
  forcedText = false,
): Promise<LineMapPayload> =>
  (await lineMapBlobsChecked(fromBlob, toBlob, dir, forcedText)) ?? { status: "absent", hunks: [] };

/** `lineMapBlobs`, or null when git failed: that says nothing of the lines. */
export const lineMapBlobsChecked = async (
  fromBlob: string,
  toBlob: string,
  dir?: string,
  forcedText = false,
): Promise<LineMapPayload | null> => {
  if (fromBlob === ABSENT_BLOB || toBlob === ABSENT_BLOB) return { status: "absent", hunks: [] };
  if (fromBlob === toBlob) return { status: "same", hunks: [] };
  const text = await gitOrNull(...inDir(dir, lineMapDiffArgs(fromBlob, toBlob, forcedText)));
  return text === null ? null : lineMapFromBlobDiff(text, forcedText);
};

/** `lineMapBlobs` that rejects when git cannot tell, and fetches nothing (`walkText`). */
export const lineMapWithin = async (
  fromBlob: string,
  toBlob: string,
  forcedText: boolean,
  options: WalkOptions,
): Promise<LineMapPayload> => {
  if (fromBlob === toBlob) return { status: "same", hunks: [] };
  const args = lineMapDiffArgs(fromBlob, toBlob, forcedText);
  const text = await walkText(args, [fromBlob, toBlob], MAX_BUFFER, options);
  return lineMapFromBlobDiff(text, forcedText);
};

export const lineMap = async (
  fromRev: string,
  fromPath: string,
  toRev: string,
  toPath: string,
  dir?: string,
): Promise<LineMapPayload> => {
  const [fromBlob, toBlob] = await Promise.all([
    blobAt(fromRev, fromPath, dir),
    blobAt(toRev, toPath, dir),
  ]);
  const forcedText =
    (await diffAttrForcesText(fromPath, dir)) || (await diffAttrForcesText(toPath, dir));
  return lineMapBlobs(fromBlob, toBlob, dir, forcedText);
};

/**
 * Whether a `diff` attribute (`*.dat diff` in .gitattributes) declares `path`
 * text — `set`, as opposed to unset, unspecified, or a driver name (a driver
 * means textconv/external output, which is not this blob's lines). Read from
 * the clone's working tree/index; a bare auto-clone has neither, so this
 * answers false there and a NUL-bearing blob stays `absent` — failing closed.
 */
export const diffAttrForcesText = async (path: string, dir?: string): Promise<boolean> =>
  (await diffAttrForcesTextChecked(path, dir)) ?? false;

/** `diffAttrForcesText`, or null when git did not say. */
export const diffAttrForcesTextChecked = async (
  path: string,
  dir?: string,
): Promise<boolean | null> => {
  const said = await gitOrNull(...inDir(dir, ["check-attr", "diff", "--", path]));
  return said === null ? null : said.trim().endsWith(": diff: set");
};

const NETWORK_ERROR_PATTERNS = [
  "error connecting to",
  "check your internet connection",
  "could not resolve host",
  "no such host",
  "connection refused",
  "connection reset",
  "connection timed out",
  "network is unreachable",
  "proxyconnect",
  "dial tcp",
  "tls handshake timeout",
  "i/o timeout",
  "context deadline exceeded",
  "temporary failure in name resolution",
  "failed to connect to",
  "couldn't connect to server",
  "could not resolve proxy",
  "resolving timed out",
  "operation timed out",
];

export const isGitNetworkErrorText = (text: string): boolean => {
  const lower = text.toLowerCase();
  return NETWORK_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
};

/** What `fetchOidOutcome` got: the commit, no answer from the remote, or an answer without it. */
export type FetchOidOutcome = "fetched" | "unreachable" | "failed";

/**
 * Fetches one commit by oid from `origin` into a FULL clone, holding the
 * clone's fetch-queue lane like every other fetch — a force-pushed-away
 * commit GitHub still serves by id. "unreachable" when git could not reach
 * the remote at all (its error reads as a network failure), "failed" when
 * the remote answered without the commit. Never call this on a
 * depth-limited clone: a plain fetch there walks to the root commit (see
 * `fetchPullRequestShallow`).
 */
export const fetchOidOutcome = (
  oid: string,
  dir: string,
  options: {
    account: Account;
    lease?: Lease | null;
    effectiveUrl?: string;
    scope?: DisposerScope;
  },
): Promise<FetchOidOutcome> =>
  fetchQueue.runExclusive(
    dir,
    {
      account: options.account,
      lease: options.lease,
    },
    async () => {
      // FETCH_HEAD is how purr's ref-less clones name the PR head (deepen's
      // commit count reads it), so this side fetch must not overwrite it.
      // `--no-write-fetch-head` is git 2.29+; an older git fetches without it.
      let activeLease = options.lease;
      if (activeLease === undefined) {
        try {
          activeLease = await options.account.lease();
        } catch {
          activeLease = null;
        }
      }
      let fetchTarget = "origin";
      let env = gitEnv();
      let prefixArgs: string[] = [];

      const rawOrigin = (await gitOrNull(...inDir(dir, ["config", "remote.origin.url"])))?.trim();
      const isLocalPathRemote =
        rawOrigin && (rawOrigin.startsWith("/") || rawOrigin.startsWith("file:"));

      if (!isLocalPathRemote) {
        const host = options.account.host().host;
        const repo = await remoteRepoOf(dir, host);
        const canonicalUrl = repo ? canonicalHttpsUrl(host, repo) : options.effectiveUrl;

        if (canonicalUrl) {
          if (!options.scope) {
            throw new Error("fetchOid requires a runtime scope for purrGitConfig");
          }
          const configPath = await purrGitConfig({ git: defaultGitRunner, scope: options.scope });
          const auth = gitAuth(activeLease ?? null, canonicalUrl, configPath);
          const unchanged = await verifyUrlUnchanged(canonicalUrl, {
            cwd: dir,
            env: auth.env,
            args: auth.args,
          });
          const finalAuth = unchanged ? auth : gitAuth(null, canonicalUrl, configPath);
          fetchTarget = canonicalUrl;
          env = finalAuth.env;
          prefixArgs = finalAuth.args;
        }
      }

      const checkCurrency = () => {
        if (activeLease && !options.account.isCurrent(activeLease)) {
          throw new AccountChangedError("account changed before spawn");
        }
      };

      const fetch = (extra: string[]) => {
        checkCurrency();
        return runGit(
          inDir(dir, [...prefixArgs, "fetch", "--quiet", "--no-tags", ...extra, fetchTarget, oid]),
          undefined,
          env,
        );
      };
      let r = await fetch(["--no-write-fetch-head"]);
      if (r.status !== 0 && r.stderr.includes("no-write-fetch-head")) r = await fetch([]);
      if (r.status === 0 && (await hasCommit(oid, dir))) return "fetched";
      return r.status !== 0 && isGitNetworkErrorText(r.stderr) ? "unreachable" : "failed";
    },
  );

/** Whether `fetchOidOutcome` brought the commit `oid` into the clone. */
export const fetchOid = async (
  oid: string,
  dir: string,
  options: {
    account: Account;
    lease?: Lease | null;
    effectiveUrl?: string;
    scope?: DisposerScope;
  },
): Promise<boolean> => (await fetchOidOutcome(oid, dir, options)) === "fetched";

export const fileContentAt = async (rev: string, path: string, dir?: string): Promise<string> =>
  (await gitOrNull(...inDir(dir, ["show", `${rev}:${path}`]))) ?? "";

/**
 * A blob's content as the line array the diff's numbering uses: split on
 * newlines, minus the empty tail the file's final newline leaves — so
 * `lines[n - 1]` is line `n`, and the length is the file's line count. Empty
 * for a file that does not exist at that rev (`fileContentAt` answers "").
 * The ONE place that rule lives: `review.blobLinesFor` (the GET .../lines
 * route, which caches the array per blob) slices what this returns.
 */
export const blobLineArray = (content: string): string[] => {
  if (content === "") return [];
  const all = content.split("\n");
  if (all.at(-1) === "") all.pop();
  return all;
};

/** One answer of `cat-file --batch`: an object, or null for a query it could not resolve. */
export interface BatchObject {
  type: string;
  /** The object's size in bytes, known without decoding it. */
  size: number;
  text: () => string;
}

/**
 * The answers in `cat-file --batch` output, one per query, in order. Ends
 * early when the output does, so a caller counts what it got.
 */
export function* batchObjects(stdout: Buffer): Generator<BatchObject | null> {
  let offset = 0;
  while (offset < stdout.length) {
    const headerEnd = stdout.indexOf(10, offset);
    if (headerEnd === -1) return;
    const header = stdout.toString("utf8", offset, headerEnd);
    const start = headerEnd + 1;
    const match = /^[0-9a-f]{40,} (\S+) (\d+)\r?$/.exec(header);
    if (!match) {
      offset = start;
      yield null;
      continue;
    }
    const size = Number(match[2]);
    if (start + size > stdout.length) return;
    yield { type: match[1]!, size, text: () => stdout.toString("utf8", start, start + size) };
    offset = start + size + 1;
  }
}

const catFileOver = async (
  flag: string,
  oids: readonly string[],
  dir?: string,
  signal?: AbortSignal,
): Promise<Buffer> => {
  const { status, stdout, stderr } = await gitRaw(inDir(dir, ["cat-file", flag]), {
    input: `${oids.join("\n")}\n`,
    signal,
  });
  signal?.throwIfAborted();
  if (status !== 0) throw new Error(`git cat-file failed: ${stderr.trim()}`);
  return stdout;
};

/** Each blob's size in bytes, its content unread. Throws when git fails or a blob is missing. */
export const blobSizes = async (
  oids: readonly string[],
  dir?: string,
  signal?: AbortSignal,
): Promise<Map<string, number>> => {
  const sizes = new Map<string, number>();
  const wanted = [...new Set(oids)];
  if (wanted.length === 0) return sizes;
  const flag = "--batch-check=%(objecttype) %(objectsize)";
  const lines = (await catFileOver(flag, wanted, dir, signal)).toString("utf8").split("\n");
  wanted.forEach((oid, i) => {
    const size = /^blob (\d+)$/.exec(lines[i] ?? "")?.[1];
    if (size === undefined) throw new Error(`git cat-file: no blob ${oid}`);
    sizes.set(oid, Number(size));
  });
  return sizes;
};

/**
 * Each blob's text, in one `cat-file --batch`. The caller bounds the total
 * (`blobSizes`): together they must fit git's output limit. Throws when git
 * fails or a blob is missing.
 */
export const blobTexts = async (
  oids: readonly string[],
  dir?: string,
  signal?: AbortSignal,
): Promise<Map<string, string>> => {
  const texts = new Map<string, string>();
  const wanted = [...new Set(oids)];
  if (wanted.length === 0) return texts;
  const objects = batchObjects(await catFileOver("--batch", wanted, dir, signal));
  for (const oid of wanted) {
    const object = objects.next().value;
    if (!object || object.type !== "blob") throw new Error(`git cat-file: no blob ${oid}`);
    texts.set(oid, object.text());
  }
  return texts;
};

/**
 * The largest file the file view reads: 5 MB. A bigger one is answered with
 * its size and no content (`FileBlobResult.tooLarge`), and the routes that
 * would read the whole of it for that view (blame `all`) refuse it, so
 * opening a huge file can't freeze purr.
 */
export const MAX_BLOB_VIEW_BYTES = 5 * 1024 * 1024;

/**
 * `path` at `rev` as the file view sizes it, from the tree's object size (no
 * content read): null when there is no file there, `tooLarge` past
 * `MAX_BLOB_VIEW_BYTES`. The ONE size check the blob and blame routes share.
 */
export const viewableBlobAt = async (
  rev: string,
  path: string,
  dir?: string,
): Promise<{ oid: string; size: number; tooLarge: boolean } | null> => {
  const entries = await lsTree(rev, path, dir, true);
  const blob = entries === null ? null : lsTreeBlob(entries, path, true);
  return blob && { ...blob, tooLarge: blob.size > MAX_BLOB_VIEW_BYTES };
};

/**
 * A blob's content by oid, under the file view's limit: null past
 * `MAX_BLOB_VIEW_BYTES`, sized first by `cat-file -s` so a huge blob's
 * content is never read. Rejects when git cannot read it. Highlighting and the
 * symbol paths built on it (outline, resolve, flow, formatting) read through
 * this, so a file the view refuses is never read whole for them either.
 */
export const viewableBlobContent = async (oid: string, dir?: string): Promise<string | null> => {
  const size = Number(await gitText(inDir(dir, ["cat-file", "-s", oid])));
  if (size > MAX_BLOB_VIEW_BYTES) return null;
  return blobContent(oid, dir);
};

/** How much text `viewableBlobContents` reads, and holds, at once. */
const MAX_VIEWABLE_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * Many blobs' contents under the file view's limit (null past it, as
 * `viewableBlobContent` answers), sized and read by one git process each. A
 * blob past the batch's own limit is left out: the caller reads it alone.
 * Throws when git fails or a blob is missing.
 */
export const viewableBlobContents = async (
  oids: readonly string[],
  dir?: string,
): Promise<Map<string, string | null>> => {
  const contents = new Map<string, string | null>();
  const wanted: string[] = [];
  let held = 0;
  for (const [oid, size] of await blobSizes(oids, dir)) {
    if (size > MAX_BLOB_VIEW_BYTES) {
      contents.set(oid, null);
    } else if (held + size <= MAX_VIEWABLE_BATCH_BYTES) {
      held += size;
      wanted.push(oid);
    }
  }
  for (const [oid, text] of await blobTexts(wanted, dir)) contents.set(oid, text);
  return contents;
};

/** A line range whose own text passes `MAX_BLOB_VIEW_BYTES` (one enormous line). */
export class BlobRangeTooLargeError extends Error {
  constructor(oid: string, from: number, to: number) {
    super(`lines ${from}–${to} of ${oid} are too large to send`);
    this.name = "BlobRangeTooLargeError";
  }
}

interface StreamOptions {
  signal?: AbortSignal | undefined;
  /**
   * Leave an object a partial clone lacks missing, where git would fetch it: as far as this git
   * can be told to (`walkEnv` lists the versions).
   */
  noFetch?: boolean;
}

/**
 * Streams git's output through `onText` (decoded as UTF-8 across chunk
 * boundaries, with each chunk's raw byte count) until `onText` answers true
 * or the output ends (`ended`, with the decoder's last text); a stop kills git.
 * Settles once git has exited (as `gitRaw` does), so an awaited read's git is
 * gone. Rejects when git or a pipe fails before a stop — `RepoMissingError`
 * for a gone clone, `GitError` otherwise — when `onText` throws, or with
 * `signal`'s reason once it aborts. The bounded readers below are built on it,
 * so none ever holds the whole output.
 */
const streamGit = (
  args: string[],
  onText: (text: string, bytes: number, ended: boolean) => boolean,
  { signal, noFetch = false }: StreamOptions = {},
): Promise<void> =>
  new Promise((settleOk, settleError) => {
    if (signal?.aborted) {
      settleError(signal.reason);
      return;
    }
    const env = noFetch ? walkEnv() : gitEnv();
    const localExtraEnv = noFetch ? NO_LAZY_FETCH : {};
    const child = spawnGit(args, { env, localExtraEnv, stdio: ["ignore", "pipe", "pipe"] });
    const decoder = new StringDecoder("utf8");
    let stderr = "";
    // Why the read was stopped (`error` undefined: `onText` had what it needed). It settles once
    // git has exited.
    let stopped: { error: unknown } | null = null;
    const stop = (error?: unknown): void => {
      if (stopped) return;
      stopped = { error };
      child.kill();
    };
    const onAbort = (): void => stop(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopped) return;
      try {
        if (onText(decoder.write(chunk), chunk.length, false)) stop();
      } catch (error) {
        stop(error);
      }
    });
    child.stdout?.on("error", (error) => stop(error));
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.stderr?.on("error", (error) => stop(error));
    // Git never started: there is no exit to wait for.
    child.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      settleError(error);
    });
    child.once("close", (code: number | null) => {
      signal?.removeEventListener("abort", onAbort);
      if (stopped) {
        if (stopped.error === undefined) settleOk();
        else settleError(stopped.error);
        return;
      }
      if (code !== 0) {
        settleError(
          REPO_MISSING_PATTERN.test(stderr)
            ? new RepoMissingError(stderr.trim())
            : new GitError(args, code, stderr),
        );
        return;
      }
      try {
        onText(decoder.end(), 0, true);
        settleOk();
      } catch (error) {
        settleError(error);
      }
    });
  });

/** Git's output passed what its reader takes. */
export class OutputTooLongError extends Error {
  constructor(maxBytes: number) {
    super(`git answered more than ${String(maxBytes)} bytes`);
    this.name = "OutputTooLongError";
  }
}

/**
 * Git's whole output, `OutputTooLongError` past `maxBytes`, where git is stopped. Fetches nothing:
 * when git fails and the clone lacks one of `revs`, that is what is thrown.
 */
const walkText = async (
  args: string[],
  revs: readonly string[],
  maxBytes: number,
  options: WalkOptions,
): Promise<string> => {
  const parts: string[] = [];
  let left = maxBytes;
  try {
    await streamGit(
      inDir(options.dir, args),
      (text, bytes) => {
        left -= bytes;
        if (left < 0) throw new OutputTooLongError(maxBytes);
        parts.push(text);
        return false;
      },
      { signal: options.signal, noFetch: true },
    );
  } catch (error) {
    if (error instanceof GitError) for (const rev of revs) await requireTreeOf(rev, options);
    throw error;
  }
  return parts.join("");
};

/** The diff of `base..head`, all of it or of `paths`, read as `walkText` does. */
export const rawDiffWithin = async (
  asked: Required<Pick<RawDiffOptions, "base" | "head" | "paths" | "renames">> &
    Pick<RawDiffOptions, "context">,
  maxBytes: number,
  options: WalkOptions,
): Promise<string> =>
  await walkText(rawDiffArgs(asked).args, [asked.base, asked.head], maxBytes, options);

/** Streams blob `oid` (`streamGit`). */
const streamBlob = (
  oid: string,
  dir: string | undefined,
  onText: (text: string, bytes: number, ended: boolean) => boolean,
  options?: StreamOptions,
): Promise<void> => streamGit(inDir(dir, ["cat-file", "blob", oid]), onText, options);

/**
 * Lines `from..to` (1-based, inclusive, clipped at the end) of blob `oid`,
 * by `blobLineArray`'s rule, and whether the blob goes on after them (`more`),
 * read as a stream: no text is kept before line `from` or after line `to`, and
 * git is stopped there. So a file past the file view's limit can still answer
 * a context range without being held whole. Rejects with
 * `BlobRangeTooLargeError` when the range's own text passes
 * `MAX_BLOB_VIEW_BYTES` UTF-8 bytes.
 */
export const readBlobRange = async (
  oid: string,
  from: number,
  to: number,
  { dir, signal, noFetch = false }: WalkOptions & StreamOptions = {},
): Promise<{ lines: string[]; more: boolean }> => {
  const lines: string[] = [];
  let more = false;
  let line = 1;
  let partial = "";
  let held = 0;
  const onText = (text: string, _bytes: number, ended: boolean): boolean => {
    let start = 0;
    while (line <= to) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) break;
      if (line >= from) {
        const tail = text.slice(start, newline);
        lines.push(partial + tail);
        held += Buffer.byteLength(tail);
        if (held > MAX_BLOB_VIEW_BYTES) throw new BlobRangeTooLargeError(oid, from, to);
      }
      partial = "";
      line += 1;
      start = newline + 1;
    }
    if (line > to) {
      more = start < text.length;
      return more;
    }
    if (line >= from) {
      const rest = text.slice(start);
      partial += rest;
      held += Buffer.byteLength(rest);
    }
    if (held > MAX_BLOB_VIEW_BYTES) throw new BlobRangeTooLargeError(oid, from, to);
    if (ended && partial !== "" && line >= from) lines.push(partial);
    return false;
  };
  await streamBlob(oid, dir, onText, { signal, noFetch });
  return { lines, more };
};

/** `readBlobRange`'s lines alone. */
export const blobLinesInRange = async (
  oid: string,
  from: number,
  to: number,
  dir?: string,
): Promise<string[]> => (await readBlobRange(oid, from, to, dir ? { dir } : {})).lines;

/**
 * Blob `oid`'s content when it is at most `maxBytes` bytes, else null, read
 * as a stream that stops at the cap: an oversized blob is never held whole.
 */
export const blobContentWithin = async (
  oid: string,
  maxBytes: number,
  dir?: string,
): Promise<string | null> => {
  const parts: string[] = [];
  let bytes = 0;
  let over = false;
  await streamBlob(oid, dir, (text, chunkBytes) => {
    bytes += chunkBytes;
    if (bytes > maxBytes) {
      over = true;
      return true;
    }
    parts.push(text);
    return false;
  });
  return over ? null : parts.join("");
};

/** What an entry of a tree is. */
export type EntryKind = "file" | "directory" | "symlink" | "submodule";

/** One entry of a directory in a revision's tree. */
export interface DirectoryEntry {
  name: string;
  kind: EntryKind;
}

const entryKindOf = (mode: string): EntryKind => {
  if (mode === "040000") return "directory";
  if (mode === "160000") return "submodule";
  return mode === "120000" ? "symlink" : "file";
};

/** The longest path or name kept while reading a list of them, far past what a file system takes. */
const MAX_PATH_TEXT = 64 * 1024;

/**
 * The entries of directory `path` (canonical, as git prints it; `""` for the root) at `rev`, a
 * commit or a tree, in git's order: at most `maxEntries` of them after the first `skip`, `cut` when
 * there are more. Git is stopped there, so a huge directory is never held whole. Null when `rev`
 * has no directory at `path`; fails as `treeEntryAt` does.
 */
export const listDirectory = async (
  rev: string,
  path: string,
  { maxEntries, skip = 0, ...options }: WalkOptions & { maxEntries: number; skip?: number },
): Promise<{ entries: DirectoryEntry[]; cut: boolean } | null> => {
  const directory = await treeEntryAt(rev, path, options);
  if (directory?.kind !== "directory") return null;
  const entries: DirectoryEntry[] = [];
  let cut = false;
  let toSkip = skip;
  let partial = "";
  const onText = (text: string): boolean => {
    const records = (partial + text).split("\0");
    partial = records.pop()!;
    for (const record of records) {
      if (toSkip > 0) {
        toSkip -= 1;
        continue;
      }
      if (entries.length === maxEntries) {
        cut = true;
        return true;
      }
      // `<mode> <type> <oid>\t<name>`
      const name = record.slice(record.indexOf("\t") + 1);
      entries.push({ name, kind: entryKindOf(record.slice(0, record.indexOf(" "))) });
    }
    cut = partial.length > MAX_PATH_TEXT;
    return cut;
  };
  const args = ["ls-tree", "-z", "--full-tree", directory.oid];
  try {
    await streamGit(inDir(options.dir, args), onText, { signal: options.signal, noFetch: true });
  } catch (error) {
    if (error instanceof GitError) await requireObject(directory.oid, options);
    throw error;
  }
  return { entries, cut };
};

export type FileBlobResult =
  | {
      tooLarge: false;
      oid: string;
      content: string;
      lines: string[];
      totalLines: number;
      binary: boolean;
      size: number;
    }
  /** Over `MAX_BLOB_VIEW_BYTES`: its size, and its content never read. */
  | { tooLarge: true; oid: string; size: number };

export const fileBlobAt = async (
  rev: string,
  path: string,
  dir?: string,
): Promise<FileBlobResult | null> => {
  const sized = await viewableBlobAt(rev, path, dir);
  if (sized === null) return null;
  if (sized.tooLarge) return { tooLarge: true, oid: sized.oid, size: sized.size };
  const content = await fileContentAt(rev, path, dir);
  const binary = content.slice(0, 8000).includes("\0");
  const lines = binary ? [] : blobLineArray(content);
  return {
    tooLarge: false,
    oid: sized.oid,
    content,
    lines,
    totalLines: lines.length,
    binary,
    size: Buffer.byteLength(content, "utf8"),
  };
};

/** Thrown when `git grep` couldn't run, or failed (e.g. a bad revision). Never for "no matches". */
export class GrepError extends Error {}

/** Most of git grep's stderr kept for an error message. */
const GREP_STDERR_CAP = 64 * 1024;

/**
 * What git grep says of a file (it goes on without it) or directory (it stops) it can't read, and
 * before 2.45 of one a partial clone lacks (it stops).
 */
const GREP_UNREADABLE = /unable to read|could not fetch [0-9a-f]+ from promisor remote/;

/** One line `git grep` printed: the file it is in, its 1-based number, and its text. */
export interface GrepRecord {
  path: string;
  line: number;
  text: string;
  /** Set when `text` is only the line's start (`GrepOptions.maxTextBytes`). */
  cut?: true;
}

export interface GrepOptions {
  /**
   * The most of one line's text kept, in bytes; purr reads past the rest. Git itself still holds
   * one file's results at a time before printing them.
   */
  maxTextBytes?: number;
  /**
   * Fail with `RevisionMissingError` when git can't read a file or directory it searches, and
   * fetch none a partial clone lacks (`StreamOptions.noFetch`). Without it git skips a file it can't read, and its matches
   * are missing without a word.
   */
  requireAll?: boolean;
  /** Lines read before and after each match too, as records like any other. */
  linesBefore?: number;
  linesAfter?: number;
  ignoreCase?: boolean;
  dir?: string;
  paths?: readonly string[];
  signal?: AbortSignal;
}

/**
 * `git grep -F` at a rev, as the lines it prints: memory stays flat however many lines
 * match, and git's output waits while the caller isn't reading, so the caller sets the
 * pace. Works against a bare clone (a rev-scoped grep reads tree objects, not the working
 * tree). Binary files are skipped (`-I`). `-z --null` makes every record
 * `<rev>:<path>\0<line>\0<text>`, so a colon inside a path can't confuse the split.
 * `patternArgs` are git grep's pattern arguments (`-e`, `--and`, `--or`, parentheses).
 *
 * Exit 1 means no matches and ends like 0. Any other end throws a `GrepError`, or the
 * signal's reason once `signal` aborts. However the caller stops reading (it returns early,
 * throws, or the signal aborts), git is killed.
 */
export async function* grepRecordsAtRev(
  rev: string,
  patternArgs: readonly string[],
  {
    ignoreCase = true,
    dir,
    paths,
    signal,
    maxTextBytes = Number.POSITIVE_INFINITY,
    linesBefore = 0,
    linesAfter = 0,
    requireAll = false,
  }: GrepOptions = {},
): AsyncGenerator<GrepRecord, void, undefined> {
  signal?.throwIfAborted();
  // git grep rejects --end-of-options in 2.43; rev is validated by callers.
  // Pathspecs follow `--` and are literal, so a path is never read as a rev
  // or a glob.
  const args = inDir(dir, [
    "grep",
    "-n",
    // A user's `grep.column` and `color.grep` would change what a record looks like.
    "--no-column",
    "--no-color",
    "-I",
    ...(ignoreCase ? ["-i"] : []),
    ...(linesBefore > 0 ? [`-B${String(linesBefore)}`] : []),
    ...(linesAfter > 0 ? [`-A${String(linesAfter)}`] : []),
    "-z",
    "--null",
    "-F",
    ...patternArgs,
    rev,
    ...(paths && paths.length > 0 ? ["--", ...paths.map(literalPathspec)] : []),
  ]);
  // `gitEnv`'s C locale pins what `-i` folds to ASCII A–Z alone; the
  // prefilter's strings are built for that rule.
  const env = requireAll ? walkEnv() : gitEnv();
  const localExtraEnv = requireAll ? NO_LAZY_FETCH : {};
  const child = spawnGit(args, { env, localExtraEnv, stdio: "pipe" });
  const { stdout, stderr } = child;
  if (!stdout || !stderr) {
    child.kill();
    throw new GrepError("git grep: launched without stdout and stderr pipes");
  }
  // A child that never started may not emit `close`; it settles on `error` then.
  const exited = new Promise<number | null>((settle, reject) => {
    child.once("error", (error) =>
      reject(new GrepError(`git grep failed to run: ${error.message}`)),
    );
    child.once("close", settle);
  });
  exited.catch(() => {});
  let errText = "";
  stderr.on("data", (chunk: Buffer) => {
    if (errText.length < GREP_STDERR_CAP) errText += chunk.toString("utf8");
  });
  const kill = (): void => {
    child.kill();
  };
  signal?.addEventListener("abort", kill, { once: true });
  let done = false;
  try {
    const prefix = `${rev}:`;
    const toRecord = ([name, line, text]: Buffer[], cut: boolean): GrepRecord | null => {
      // With lines around matches, git prints `--` on a line of its own between groups.
      const head = name!.toString("utf8").replace(/^--\n/, "");
      const number = Number(line!.toString("utf8"));
      if (!head.startsWith(prefix) || !Number.isInteger(number)) return null;
      const path = head.slice(prefix.length);
      if (!cut) return { path, line: number, text: text!.toString("utf8") };
      // The cap can fall inside a character: `write` leaves its first bytes out.
      return { path, line: number, text: new StringDecoder("utf8").write(text!), cut };
    };
    // A record is `<rev>:<path>\0<line>\0<text>\n`. A path may hold a newline but never a
    // NUL, and text never holds a newline, so each field ends at its own delimiter. Fields
    // are read as bytes arrive, each byte scanned once, however long a line is.
    const delimiters = [0x00, 0x00, 0x0a] as const;
    let fields: Buffer[] = [];
    let parts: Buffer[] = [];
    let held = 0;
    let cut = false;
    const keep = (part: Buffer): void => {
      if (fields.length < 2 && held + part.length > MAX_PATH_TEXT) {
        throw new GrepError("git grep: a path is too long to read");
      }
      const room = fields.length === 2 ? maxTextBytes - held : part.length;
      if (part.length > room) cut = true;
      const kept = part.length > room ? part.subarray(0, room) : part;
      held += kept.length;
      if (kept.length > 0 || parts.length === 0) parts.push(kept);
    };
    try {
      for await (const chunk of stdout as AsyncIterable<Buffer>) {
        let from = 0;
        while (from < chunk.length) {
          const at = chunk.indexOf(delimiters[fields.length]!, from);
          if (at === -1) {
            keep(chunk.subarray(from));
            break;
          }
          keep(chunk.subarray(from, at));
          from = at + 1;
          fields.push(parts.length === 1 ? parts[0]! : Buffer.concat(parts));
          parts = [];
          held = 0;
          if (fields.length < delimiters.length) continue;
          const record = toRecord(fields, cut);
          fields = [];
          cut = false;
          if (!record) continue;
          yield record;
          // Records already read would otherwise keep coming after an abort.
          signal?.throwIfAborted();
        }
      }
    } catch (error) {
      // A git that never started fails its stdout too; say why it didn't start.
      child.kill();
      await exited;
      throw error;
    }
    // A last record without its newline is still whole.
    if (fields.length === delimiters.length - 1) {
      const record = toRecord([...fields, Buffer.concat(parts)], cut);
      if (record) yield record;
    }
    const status = await exited;
    signal?.throwIfAborted();
    if (requireAll && GREP_UNREADABLE.test(errText)) throw new RevisionMissingError(rev);
    if (status !== 0 && status !== 1) {
      throw new GrepError(errText.trim() || `git grep exited with ${String(status)}`);
    }
    done = true;
  } finally {
    signal?.removeEventListener("abort", kill);
    if (!done) {
      child.kill();
      await exited.catch(() => {});
    }
  }
}

/**
 * `grepRecordsAtRev`, a line at a time: `onLine(path, line, text)` runs for each as git
 * prints it. A throw from `onLine` stops the grep with its reason.
 */
export const grepAtRev = async (
  rev: string,
  patternArgs: readonly string[],
  onLine: (path: string, line: number, text: string) => void,
  options: GrepOptions = {},
): Promise<void> => {
  for await (const { path, line, text } of grepRecordsAtRev(rev, patternArgs, options)) {
    onLine(path, line, text);
  }
};

/**
 * `git grep -l -w -F` at a rev: returns the repo-relative paths of non-binary
 * files at `rev` matching `patternArgs`. `-l -z` prints `<rev>:<path>\0` per
 * matching file and stops scanning each file after its first match. Exit 1
 * means no matches and resolves to `[]`.
 */
export const grepFilesAtRev = (
  rev: string,
  patternArgs: readonly string[],
  {
    ignoreCase = false,
    wordRegexp = true,
    dir,
    paths,
    signal,
  }: {
    ignoreCase?: boolean;
    wordRegexp?: boolean;
    dir?: string;
    paths?: readonly string[];
    signal?: AbortSignal;
  } = {},
): Promise<string[]> =>
  new Promise((done, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const args = inDir(dir, [
      "grep",
      "-l",
      "--no-color",
      ...(wordRegexp ? ["-w"] : []),
      "-I",
      ...(ignoreCase ? ["-i"] : []),
      "-z",
      "-F",
      ...patternArgs,
      rev,
      ...(paths && paths.length > 0 ? ["--", ...paths.map(literalPathspec)] : []),
    ]);
    const child = spawnGit(args, { env: gitEnv(), stdio: "pipe" });
    const { stdout, stderr } = child;
    if (!stdout || !stderr) {
      child.kill();
      reject(new GrepError("git grep: launched without stdout and stderr pipes"));
      return;
    }
    const prefix = `${rev}:`;
    const files: string[] = [];
    let parts: Buffer[] = [];
    let failed: { reason: unknown } | null = null;
    const stop = (reason: unknown): void => {
      if (failed) return;
      failed = { reason };
      child.kill();
    };
    const emitRecord = (): void => {
      const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      parts = [];
      const raw = buf.toString("utf8").replace(/^\n+/, "");
      if (raw.startsWith(prefix)) {
        const path = raw.slice(prefix.length);
        if (path) files.push(path);
      }
    };
    stdout.on("data", (chunk: Buffer) => {
      let from = 0;
      while (from < chunk.length) {
        if (failed) return;
        const at = chunk.indexOf(0x00, from);
        if (at === -1) {
          parts.push(chunk.subarray(from));
          return;
        }
        parts.push(chunk.subarray(from, at));
        from = at + 1;
        emitRecord();
      }
    });
    let errText = "";
    stderr.on("data", (chunk: Buffer) => {
      if (errText.length < GREP_STDERR_CAP) errText += chunk.toString("utf8");
    });
    const onAbort = (): void => stop(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(new GrepError(`git grep failed to run: ${error.message}`));
    });
    child.on("close", (status) => {
      signal?.removeEventListener("abort", onAbort);
      if (failed) {
        reject(failed.reason);
        return;
      }
      if (parts.length > 0) emitRecord();
      if (status === 0 || status === 1) done(files);
      else reject(new GrepError(errText.trim() || `git grep exited with ${String(status)}`));
    });
  });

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
  originalLine?: number;
  author: string;
  /** ISO 8601, reconstructed from the porcelain's `author-time` (epoch seconds) —
   * `author-tz` is intentionally dropped: every consumer (`relativeTime`/
   * `exactTime` in the web client) renders in the VIEWER's local zone, so the
   * commit's original offset never surfaces regardless. */
  authorTime: string;
  summary: string;
  pathAtCommit?: string;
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
  /**
   * The line is attributed to a SHALLOW ROOT: its true author is this commit
   * or an older one that has not been downloaded. Set only when the
   * porcelain record carries `boundary` AND the commit is in the clone's
   * `shallow` file — a complete repo's root commit is a boundary too
   * (verified), so `boundary` on its own is not a shallow signal.
   */
  shallow?: true;
  /**
   * Standard blame only (`standardBlame`): why this line has no earlier
   * version to go back to (`noEarlierVersion`).
   */
  noEarlier?: "shallow" | "root" | "created";
  /** Git's `boundary` marker: blame did not walk past this commit (a root,
   * a shallow root, or the bottom of a `C^!` range). */
  boundary?: true;
  /** The blamed commit's parent and the line's path there (porcelain's
   * `previous`), absent when the commit introduced the line from nothing. */
  previous?: { oid: string; path: string };
}

/**
 * Thrown when `git blame` itself fails (bad rev, binary file, path missing at
 * that rev) — mapped to a 400 by the server, since it's always caller input,
 * never a connectivity problem.
 */
export class BlameError extends Error {}

// 40 hex chars for a SHA-1 repo, 64 for a SHA-256 one (`git init
// --object-format=sha256`) — both are real, supported oid lengths; hardcoding
// 40 would throw "malformed" on every single line of a SHA-256 repo's blame.
const BLAME_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: \d+)?$/;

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
export const parseBlamePorcelain = (
  raw: string,
  requestedPath: string,
  /** The clone's shallow roots — see `BlameLine.shallow`. Empty for a complete clone. */
  roots: ReadonlySet<string> = new Set(),
): BlameLine[] => {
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
      // A BlameError (not a plain Error) so this maps to a clean 400 rather
      // than an uncaught 500 — any residual parse failure here is caller
      // input (an odd rev, an unsupported oid length), never a purr bug the
      // client should see as an internal error.
      throw new BlameError(`malformed git blame porcelain header: ${headerLine}`);
    }
    const oid = header[1];
    const origLine = Number(header[2]);
    const finalLine = Number(header[3]);
    index++;
    let author = "";
    let authorTimeEpoch: number | null = null;
    let summary = "";
    let filename = requestedPath;
    let boundary = false;
    let previous: { oid: string; path: string } | undefined;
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
      else if (line.startsWith("filename ")) {
        filename = decodeDiffPath(line.slice("filename ".length));
      } else if (line.startsWith("previous ")) {
        const rest = line.slice("previous ".length);
        const space = rest.indexOf(" ");
        if (space > 0) {
          previous = { oid: rest.slice(0, space), path: decodeDiffPath(rest.slice(space + 1)) };
        }
      }
      // `boundary` is a BARE marker line (no value) — git emits it for any
      // commit whose parents blame will not walk into: a shallow root, and
      // also a complete repo's own root commit.
      else if (line === "boundary") boundary = true;
      // author-mail, author-tz and committer* are read (to advance past
      // them) but not surfaced — none has a consumer.
    }
    if (authorTimeEpoch === null || Number.isNaN(authorTimeEpoch)) {
      throw new BlameError(`malformed git blame porcelain record for ${oid}: missing author-time`);
    }
    result.push({
      line: finalLine,
      originalLine: origLine,
      oid,
      short: oid.slice(0, 7),
      author,
      authorTime: new Date(authorTimeEpoch * 1000).toISOString(),
      summary,
      pathAtCommit: filename,
      ...(filename !== requestedPath ? { previousPath: filename } : {}),
      ...(boundary && roots.has(oid) ? { shallow: true as const } : {}),
      ...(boundary ? { boundary: true as const } : {}),
      ...(previous ? { previous } : {}),
    });
  }
  return result;
};

/**
 * What a walk needs beyond a local provider's allowlist (`localGitEnv`
 * already keeps system and global config out).
 */
const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: "1" } as const;

/**
 * The environment every blame and line-history git call runs with: the
 * user's system and global config can't change an answer (a global
 * `blame.ignoreRevsFile`, a diff algorithm), and a partial clone never
 * fetches a missing object behind purr's back, given a git that honours
 * `GIT_NO_LAZY_FETCH` everywhere: 2.45.1 and later, and the security
 * releases 2.39.4, 2.40.2, 2.41.1, 2.42.2, 2.43.4 and 2.44.1. Plain 2.45.0
 * honours it in `cat-file` but blame's rename detection still fetches; plain
 * 2.44.0 and older fetch regardless. Repository-local config still applies.
 */
export const walkEnv = (): NodeJS.ProcessEnv => ({
  ...gitEnv(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  ...NO_LAZY_FETCH,
});

/** A walk's launch options: `walkEnv`, or in a local provider's repository `NO_LAZY_FETCH`. */
const walkLaunch = () => ({ env: walkEnv(), localExtraEnv: NO_LAZY_FETCH });

/** Where and under what signal a walk's git call runs. */
export interface WalkOptions {
  dir?: string;
  signal?: AbortSignal;
}

/** `git args` in the walk's environment (`walkEnv`): nothing is fetched. */
export const walkGit = (args: string[], { dir, signal }: WalkOptions = {}) =>
  gitRaw(inDir(dir, args), { ...walkLaunch(), ...(signal ? { signal } : {}) });

/**
 * Whether the clone holds `oid`, without fetching it: a partial clone's
 * object it hasn't downloaded is not held. Unlike `hasObject`, which lets git
 * fetch it.
 */
const holdsObject = async (oid: string, options: WalkOptions): Promise<boolean> =>
  (await walkGit(["cat-file", "-e", oid], options)).status === 0;

/**
 * What `path` (literal, from the repository root; `""` for the root itself) names at `rev`, a
 * commit or a tree, or null when `rev` has nothing there. Read from trees alone, without
 * fetching. A `RevisionMissingError` when the clone lacks `rev` or a tree on the way; the object
 * `path` names may itself be missing.
 *
 * One level at a time, by each tree's own oid: since git 2.45 a longer path through an unreadable
 * tree fails exactly like one that isn't there, and `<rev>:<path>` walks on into a submodule
 * whose commit the clone happens to hold.
 */
export const treeEntryAt = async (
  rev: string,
  path: string,
  options: WalkOptions = {},
): Promise<{ kind: EntryKind; oid: string } | null> => {
  const read = async (args: string[], object: string): Promise<string> => {
    const { status, stdout, stderr } = await walkGit(args, options);
    if (status === 0) return stdout.toString("utf8");
    await requireObject(object, options);
    throw new GitError(args, status, stderr);
  };
  // Git fails on a commit it holds without its tree, naming neither: `requireTreeOf` tells.
  const peel = ["rev-parse", "--verify", `${rev}^{tree}`];
  const peeled = await walkGit(peel, options);
  if (peeled.status !== 0) {
    await requireTreeOf(rev, options);
    throw new GitError(peel, peeled.status, peeled.stderr);
  }
  const root = peeled.stdout.toString("utf8").trim();
  let entry: { kind: EntryKind; oid: string } = { kind: "directory", oid: root };
  if (path === "") return entry;
  for (const name of path.split("/")) {
    if (entry.kind !== "directory") return null;
    const args = gitArgv({
      options: ["ls-tree", "-z", "--full-tree"],
      revs: [entry.oid],
      paths: [name],
    });
    // `<mode> <type> <oid>\t<name>`
    const record = (await read(args, entry.oid))
      .split("\0")
      .find((listed) => listed.slice(listed.indexOf("\t") + 1) === name);
    if (!record) return null;
    const [mode, , oid] = record.slice(0, record.indexOf("\t")).split(" ");
    entry = { kind: entryKindOf(mode!), oid: oid! };
  }
  return entry;
};

type PathObject =
  | { kind: "held" | "missing"; oid: string }
  | { kind: "absent" }
  | { kind: "unknown" };

/**
 * Whether the clone holds the file `path` names at `rev` (`treeEntryAt`): a blob (a regular file
 * or a symlink) it holds or lacks; `absent` when the held trees say there's no file there (no
 * entry, a directory or a submodule at the path, or something other than a directory on the
 * way); `unknown` when the commit or a tree on the way isn't held.
 */
const pathObject = async (rev: string, path: string, options: WalkOptions): Promise<PathObject> => {
  let entry;
  try {
    entry = await treeEntryAt(rev, path, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { kind: "unknown" };
  }
  if (entry?.kind !== "file" && entry?.kind !== "symlink") return { kind: "absent" };
  return { kind: (await holdsObject(entry.oid, options)) ? "held" : "missing", oid: entry.oid };
};

/**
 * The objects git's message says it failed to read: a diagnostic line
 * (`fatal: ` or `error: `) that opens with one of git's read-failure phrases
 * and names the object right after it, in the shapes git prints: a
 * promisor's "could not fetch <oid> from promisor remote", blame's "Cannot
 * read blob <oid> for path …", "bad object <oid>", "unable to read <oid>",
 * "unable to read tree <oid>", "unable to read tree (<oid>)", "unable to
 * read blob object <oid>". Hex anywhere else, or a phrase further into the
 * line, is a file name's text, not an object git failed to read. A line
 * starts after a newline only (`^` with the `m` flag would also match after
 * U+2028, which a file name can hold). `gitEnv` keeps these messages in English.
 */
const FAILED_READ =
  /(?<=^|\n)(?:fatal|error): (?:could not fetch|cannot read blob|bad object|unable to read(?: tree| blob object)?) (?:\(([0-9a-f]{64}|[0-9a-f]{40})\)|([0-9a-f]{64}|[0-9a-f]{40})\b)/gi;

/** A path a git call resolved at a fixed commit. */
export interface PathRead {
  rev: string;
  path: string;
}

/**
 * What git's message has on a line before a path it prints: "file <path> has
 * only 1 line", "no such path <path> in …", "path '<path>' does not exist".
 */
const BEFORE_PATH = /(?:^|\n)(?:fatal|error): (?:[^\n]* )?(?:file|path) '?$/;

/**
 * Whether `line`, at `index` of git's message, is text of `path`: git prints a
 * requested path unquoted, so one with a newline can put a line of its own
 * there. The path has to be printed around it, after words that announce one,
 * in full or up to where git cut a long message short. Without those words, two
 * of git's own lines can happen to read like the path.
 */
const isEchoed = (stderr: string, index: number, line: string, path: string): boolean => {
  // git prints a control character other than tab and newline as `?`.
  // oxlint-disable-next-line no-control-regex -- the characters git replaces
  const asPrinted = (text: string): string => text.replace(/[\0-\x08\x0b-\x1f\x7f]/g, "?");
  const message = asPrinted(stderr);
  const printed = asPrinted(path);
  for (
    let at = printed.indexOf(`\n${line}`);
    at !== -1;
    at = printed.indexOf(`\n${line}`, at + 1)
  ) {
    const start = index - 1 - at;
    if (start < 0 || !BEFORE_PATH.test(message.slice(0, start))) continue;
    let length = 0;
    while (length < printed.length && message[start + length] === printed[length]) length++;
    if (length <= at + line.length) continue;
    // Cut short, the message ends there, perhaps inside a character.
    const next = message[start + length];
    if (length === printed.length || next === undefined || next === "\n" || next === "\uFFFD") {
      return true;
    }
  }
  return false;
};

/**
 * Why a git call in the walk's environment failed, given what it read:
 * `reads` are the paths it resolved at fixed commits; an object git says it
 * failed to read (`FAILED_READ`) is what it couldn't read further along
 * (blame and rename detection follow a file's history, renames included,
 * and name the object they miss). `absent` when a read's path isn't there,
 * whatever else the call lacked; else `missing` when the clone lacks an
 * object the call needed or can't tell (an unreadable tree); else `error`.
 *
 * Asked of git rather than read off the message: with lazy fetching off,
 * git 2.45 and later report a missing blob as a path that doesn't exist
 * ("no such path", "bad file").
 */
export const readFailure = async (
  stderr: string,
  reads: readonly PathRead[],
  options: WalkOptions,
): Promise<"missing" | "absent" | "error"> => {
  const found = await Promise.all(reads.map(({ rev, path }) => pathObject(rev, path, options)));
  if (found.some((f) => f.kind === "absent")) return "absent";
  if (found.some((f) => f.kind === "missing" || f.kind === "unknown")) return "missing";
  for (const { index, 0: line, 1: inParens, 2: bare } of stderr.matchAll(FAILED_READ)) {
    if (reads.some(({ path }) => isEchoed(stderr, index, line, path))) continue;
    if (!(await holdsObject((inParens ?? bare)!.toLowerCase(), options))) return "missing";
  }
  return "error";
};

/**
 * Why a blamed line has no earlier version to go back to, from blame's own
 * facts: its commit is a shallow root (the older history isn't downloaded),
 * the repository's root, or the commit that created the line's file. Null
 * when blame names a `previous`. The one rule for both a blame gutter's
 * "Blame before this change" and the line-before route.
 */
export const noEarlierVersion = (facts: {
  shallow: boolean;
  root: boolean;
  previous: boolean;
}): "shallow" | "root" | "created" | null => {
  if (facts.shallow) return "shallow";
  if (facts.previous) return null;
  return facts.root ? "root" : "created";
};

/** `git blame` with the options every purr blame pins. */
// git blame rejects --end-of-options in 2.43; rev is validated by callers.
export const blameArgs = (extra: string[]): string[] => [
  ...BLAME_PINS,
  "blame",
  "--line-porcelain",
  "--no-textconv",
  "--diff-algorithm=myers",
  ...extra,
];

/**
 * `git diff` with the options every line-history diff pins. `--no-color`
 * matters: a repository's own `color.ui=always` would otherwise colour the
 * hunk headers the parser reads.
 */
export const diffArgs = (extra: string[]): string[] => [
  ...COMPARE_PINS,
  ...PATCH_PINS,
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--diff-algorithm=myers",
  ...COMPARE_OPTIONS,
  ...PATCH_OPTIONS,
  ...extra,
];

/** `.git-blame-ignore-revs` at a revision, checked against the clone. */
export interface IgnoreList {
  /** Commits present in the clone: what blame is told to ignore. */
  revs: string[];
  /** Listed ids the clone doesn't have, so they can't be ignored. */
  unavailable: number;
  /** Listed tokens that aren't commit ids: malformed, or another object type. */
  invalid: number;
  /** The ignore file's blob id at the revision, or null when there is none. */
  blob: string | null;
}

const IGNORE_FILE = ".git-blame-ignore-revs";

/**
 * The ignore list GitHub would apply when blaming at `rev`: the file as it is
 * AT that revision, never the worktree's or an older one. Every id is checked
 * with one batched `cat-file`; only commits the clone has reach git.
 */
export const readIgnoreList = async (rev: string, dir?: string): Promise<IgnoreList> => {
  // Through the walk's environment: on a partial clone, reading the file or
  // checking its ids must never fetch an object behind purr's back.
  const walk = walkLaunch();
  const spec = `${rev}:${IGNORE_FILE}`;
  const parsed = await gitRaw(inDir(dir, ["rev-parse", "--verify", "--quiet", spec]), walk);
  if (REPO_MISSING_PATTERN.test(parsed.stderr)) throw new RepoMissingError(parsed.stderr.trim());
  const blob = parsed.status === 0 ? parsed.stdout.toString("utf8").trim() : "";
  if (!blob) return { revs: [], unavailable: 0, invalid: 0, blob: null };
  const read = await gitRaw(inDir(dir, ["cat-file", "blob", blob]), walk);
  // A file the clone doesn't hold (a partial clone) can't be applied.
  if (read.status !== 0) return { revs: [], unavailable: 0, invalid: 0, blob };
  const content = read.stdout.toString("utf8");
  const ids: string[] = [];
  let invalid = 0;
  for (const raw of content.split("\n")) {
    const token = raw.replace(/#.*$/, "").trim();
    if (token === "") continue;
    if (FULL_OID.test(token)) ids.push(token);
    else invalid++;
  }
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { revs: [], unavailable: 0, invalid, blob };
  const run = await gitRaw(inDir(dir, ["cat-file", "--batch-check=%(objectname) %(objecttype)"]), {
    input: `${unique.join("\n")}\n`,
    ...walk,
  });
  if (run.status !== 0) {
    if (REPO_MISSING_PATTERN.test(run.stderr)) throw new RepoMissingError(run.stderr.trim());
    throw new BlameError(run.stderr.trim() || "could not check .git-blame-ignore-revs");
  }
  const revs: string[] = [];
  let unavailable = 0;
  for (const line of run.stdout.toString("utf8").split("\n")) {
    if (line === "") continue;
    const [, type] = line.split(" ");
    if (type === "commit") revs.push(line.slice(0, line.indexOf(" ")));
    else if (type === "missing") unavailable++;
    else invalid++;
  }
  return { revs, unavailable, invalid, blob };
};

/**
 * A repository's own `blame.ignoreRevsFile` names a file git can't read, so
 * every blame fails until the setting is fixed. Caller-visible (a 400).
 */
export class BlameConfigError extends BlameError {}

/** `standardBlame`'s answer: the lines, and what the ignore list did. */
export interface StandardBlame {
  lines: BlameLine[];
  ignoredRevs: number;
  ignoredUnavailable: number;
  ignoredInvalid: number;
  ignoreList: string | null;
}

/** Above this many ignored ids, they go to git through a file, not argv. */
const MAX_IGNORE_ARGS = 1000;

/**
 * The one way purr computes standard blame — the gutter, the popover's top,
 * and the file-at-commit gutter. Blames `path` at `rev` over the inclusive
 * 1-based `[from, to]`, honouring `.git-blame-ignore-revs` read at `rev` the
 * way GitHub does (unless `ignoreRevs` is false). Any configured ignore file
 * is cleared first (`--ignore-revs-file ''`), so the answer depends on the
 * revision alone. Works against a bare clone.
 */
export const standardBlame = async (
  dir: string | undefined,
  rev: string,
  path: string,
  { from, to }: { from: number; to: number },
  { ignoreRevs, signal }: { ignoreRevs: boolean; signal?: AbortSignal },
): Promise<StandardBlame> => {
  const list = ignoreRevs
    ? await readIgnoreList(rev, dir)
    : { revs: [], unavailable: 0, invalid: 0, blob: null };
  let tempDir: string | null = null;
  const ignoreArgs: string[] = ["--ignore-revs-file", ""];
  if (list.revs.length > MAX_IGNORE_ARGS) {
    tempDir = mkdtempSync(join(tmpdir(), "purr-ignore-revs-"));
    const file = join(tempDir, "revs");
    writeFileSync(file, `${list.revs.join("\n")}\n`);
    ignoreArgs.push("--ignore-revs-file", file);
  } else {
    for (const oid of list.revs) ignoreArgs.push("--ignore-rev", oid);
  }
  try {
    const result = await gitRaw(
      inDir(dir, blameArgs([...ignoreArgs, "-L", `${from},${to}`, rev, "--", path])),
      { ...walkLaunch(), ...(signal ? { signal } : {}) },
    );
    const stderr = result.stderr.trim();
    if (result.status !== 0) {
      if (REPO_MISSING_PATTERN.test(stderr)) throw new RepoMissingError(stderr);
      if (/could not open object name list/.test(stderr)) {
        const configured = (
          await gitOrNull(...inDir(dir, ["config", "--get", "blame.ignoreRevsFile"]))
        )?.trim();
        throw new BlameConfigError(
          `this repository's blame.ignoreRevsFile names ${configured ? `"${configured}"` : "a file"}, which git can't read — fix or unset blame.ignoreRevsFile`,
        );
      }
      throw new BlameError(
        stderr || `git blame failed for ${path} at ${rev} (lines ${from}-${to})`,
      );
    }
    return {
      lines: parseBlamePorcelain(result.stdout.toString("utf8"), path, await shallowRoots(dir)).map(
        (line) => {
          const reason = noEarlierVersion({
            shallow: line.shallow === true,
            root: line.boundary === true && line.shallow !== true,
            previous: line.previous !== undefined,
          });
          return reason ? { ...line, noEarlier: reason } : line;
        },
      ),
      ignoredRevs: list.revs.length,
      ignoredUnavailable: list.unavailable,
      ignoredInvalid: list.invalid,
      ignoreList: list.blob,
    };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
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
  /**
   * First parent commit oid when downloaded in the clone; omitted on root
   * commits and shallow-root boundaries where the parent object is absent.
   */
  parent?: string;
  /** How this commit touched `path` (`git log --name-status`). */
  status?: FileStatus;
}

/** Thrown when `git log --follow` itself fails (bad rev), or its output
 * can't be parsed; mapped to a 400 — always caller input, never purr's bug. */
export class HistoryError extends Error {}

/**
 * The most commits `fileHistory` ever returns — the History section is one
 * unvirtualized list in `BlamePanel`, and `--follow` has no server-side
 * concept of "this file's diff is huge" the way blame's `-L` range does to
 * bound itself. `HistoryResult.truncated` tells the caller when the real
 * history is longer, so the panel can point at GitHub's own commits view
 * instead of rendering thousands of rows.
 */
export const MAX_HISTORY_COMMITS = 200;

/** `fileHistory`'s result: the (possibly capped) commit list, plus whether
 * the real history is longer than `MAX_HISTORY_COMMITS`. */
export interface HistoryResult {
  commits: HistoryEntry[];
  truncated: boolean;
  /**
   * `shallow` when the OLDEST commit returned is a shallow root: older
   * commits exist upstream and have not been downloaded, and rename
   * tracking cannot follow past that point (there is nothing to follow
   * into). The list is served either way — annotated, never refused.
   */
  history: CloneHistory;
}

// A NUL-only, no-`--name-status` format: every field is its own %x00-terminated
// token, with NOTHING else combined into this call. This is what makes it
// immune to the vulnerability an earlier version of this parser had — that
// version delimited records with \x01 and fields with \x1f, both ordinary
// bytes a commit's `%an`/`%s` can legitimately contain (verified live:
// `git commit -F` accepts a message containing raw \x01 and \x1f bytes,
// which silently corrupted that record's parse). NUL is the one delimiter
// git itself refuses to let through: "error: a NUL byte in commit log
// message not allowed" (verified live), and the same holds for every other
// metadata field — a NUL byte can't even survive into argv (execve
// truncates a C string at the first NUL), so no attacker-controlled commit
// content can ever forge one of these tokens. `-z` (rather than relying on
// the format string's own trailing newline) is required for this: without
// it, git still appends a bare `\n` after each entry regardless of the
// format string, which would reintroduce exactly the kind of stray
// separator this format is designed to avoid (verified live).
const HISTORY_META_FORMAT = "%H%x00%h%x00%P%x00%an%x00%aI%x00%s%x00";

/** One metadata record, parsed off `HISTORY_META_FORMAT`'s output. */
type HistoryMeta = Pick<HistoryEntry, "oid" | "short" | "author" | "date" | "subject"> & {
  firstParent?: string;
};

/**
 * Parses `git log --follow -z --format=HISTORY_META_FORMAT`'s output: with
 * `-z` and no `--name-status`, git terminates each entry with its OWN extra
 * NUL on top of the format string's trailing `%x00` (verified live) — so
 * every record is exactly 7 NUL-terminated tokens (6 real fields + that
 * spacer), not 6, and splitting the whole stream on NUL then walking it in
 * fixed strides of 7 needs no record-boundary marker at all: NUL can never
 * appear inside a field (see `HISTORY_META_FORMAT`'s doc), so this can't be
 * broken by content, only by a `git log` version whose entry-terminator
 * behavior differs from what was verified.
 */
const parseHistoryMeta = (raw: string): HistoryMeta[] => {
  const tokens = raw.split("\x00");
  const metas: HistoryMeta[] = [];
  for (let index = 0; index + 6 <= tokens.length; index += 7) {
    const oid = tokens[index];
    const short = tokens[index + 1];
    const parentsRaw = tokens[index + 2];
    const author = tokens[index + 3];
    const date = tokens[index + 4];
    const subject = tokens[index + 5];
    if (
      oid === undefined ||
      short === undefined ||
      parentsRaw === undefined ||
      author === undefined ||
      date === undefined
    ) {
      throw new HistoryError("malformed git log --follow metadata output");
    }
    const firstParent = parentsRaw.trim().split(/\s+/)[0] || undefined;
    metas.push({
      oid,
      short,
      author,
      date,
      subject: subject ?? "",
      ...(firstParent ? { firstParent } : {}),
    });
  }
  return metas;
};

/** A full-length oid, SHA-1 or SHA-256 (see `BLAME_HEADER`'s doc). */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Parses `git log --follow -z --name-status --format=%H%x00`'s output into
 * a path/previousPath per commit oid. The header here is JUST the oid — a
 * value git itself guarantees is always a fixed-length hex string, never
 * influenced by commit content — so record boundaries are found by matching
 * that shape rather than by a delimiter byte, and this call carries no
 * attacker-controlled text at all (no author, no subject) for a delimiter
 * confusion to exploit in the first place. The one residual assumption: a
 * file whose OWN NAME happens to be a bare 40/64-hex string could be
 * misread as a commit boundary instead of a rename's old/new path — an
 * exceedingly narrow, self-inflicted edge case, not the attacker-controlled
 * vulnerability this two-call split exists to close.
 */
const parseHistoryPaths = (
  raw: string,
  requestedPath: string,
): Map<string, { path: string; previousPath?: string; status?: FileStatus }> => {
  const tokens = raw.split("\x00").filter((token) => token !== "");
  const byOid = new Map<string, { path: string; previousPath?: string; status?: FileStatus }>();
  let index = 0;
  while (index < tokens.length) {
    const oid = tokens[index];
    if (oid === undefined || !OID.test(oid)) {
      index++;
      continue;
    }
    index++;
    const nameStatusTokens: string[] = [];
    while (index < tokens.length) {
      const next = tokens[index];
      if (next !== undefined && OID.test(next)) break;
      if (next !== undefined) {
        // The first name-status token of each commit carries a stray
        // leading `\n` (git's own entry terminator, same shape verified for
        // the metadata call above).
        nameStatusTokens.push(nameStatusTokens.length === 0 ? next.replace(/^\n/, "") : next);
      }
      index++;
    }
    const [file] = parseNameStatus(nameStatusTokens.join("\0"));
    const info: { path: string; previousPath?: string; status?: FileStatus } = {
      path: file?.path ?? requestedPath,
      ...(file ? { status: file.status } : {}),
    };
    if (file && file.status === "renamed" && file.oldPath !== file.path) {
      info.previousPath = file.oldPath;
    }
    byOid.set(oid, info);
  }
  return byOid;
};

/**
 * `path`'s rename-aware commit history up to `rev` (`git log --follow`),
 * capped at `MAX_HISTORY_COMMITS` (`truncated` reports whether the real
 * history is longer). Works against a bare clone: `rev` is always passed
 * explicitly. Two separate `git log --follow` spawns — one NUL-only format
 * for the metadata (immune to attacker-controlled commit content by
 * construction), one carrying just oids + `--name-status` for rename
 * tracking (carries no attacker-controlled text at all) — joined by oid;
 * see `HISTORY_META_FORMAT`'s and `parseHistoryPaths`'s docs for why this
 * split exists instead of one combined call.
 */
export const fileHistory = async (
  rev: string,
  path: string,
  dir?: string,
): Promise<HistoryResult> => {
  const limit = `-n${MAX_HISTORY_COMMITS + 1}`;
  const metaResult = await runGit(
    inDir(
      dir,
      gitArgv({
        pins: [...COMPARE_PINS, ...LOG_PINS],
        options: [
          "log",
          "--follow",
          "-z",
          limit,
          ...COMPARE_OPTIONS,
          `--format=${HISTORY_META_FORMAT}`,
        ],
        revs: [rev],
        paths: [path],
      }),
    ),
  );
  if (metaResult.status !== 0) {
    if (REPO_MISSING_PATTERN.test(metaResult.stderr)) {
      throw new RepoMissingError(metaResult.stderr.trim());
    }
    const detail = metaResult.stderr.trim();
    throw new HistoryError(detail || `git log --follow failed for ${path} at ${rev}`);
  }
  const pathResult = await runGit(
    inDir(
      dir,
      gitArgv({
        pins: [...COMPARE_PINS, ...LOG_PINS],
        options: [
          "log",
          "--follow",
          "-z",
          limit,
          "--name-status",
          ...NO_DRIVERS,
          ...COMPARE_OPTIONS,
          "--format=%H%x00",
        ],
        revs: [rev],
        paths: [path],
      }),
    ),
  );
  if (pathResult.status !== 0) {
    const detail = pathResult.stderr.trim();
    throw new HistoryError(
      detail || `git log --follow (rename tracking) failed for ${path} at ${rev}`,
    );
  }
  const metas = parseHistoryMeta(metaResult.stdout);
  const paths = parseHistoryPaths(pathResult.stdout, path);
  const roots = await shallowRoots(dir);
  const commits: HistoryEntry[] = metas.map(({ firstParent, ...meta }) => {
    const isShallowRoot = roots.has(meta.oid);
    const pathInfo = paths.get(meta.oid) ?? { path };
    // Git's grafted diff at a shallow boundary sees an empty parent tree and
    // reports `A` even when the file already existed before the shallow cut.
    const status = isShallowRoot && pathInfo.status === "added" ? undefined : pathInfo.status;
    return {
      ...meta,
      path: pathInfo.path,
      ...(pathInfo.previousPath ? { previousPath: pathInfo.previousPath } : {}),
      ...(status ? { status } : {}),
      ...(firstParent && !isShallowRoot ? { parent: firstParent } : {}),
    };
  });
  const truncated = commits.length > MAX_HISTORY_COMMITS;
  const returned = truncated ? commits.slice(0, MAX_HISTORY_COMMITS) : commits;
  const oldest = returned[returned.length - 1];
  return {
    commits: returned,
    truncated,
    history: oldest && roots.has(oldest.oid) ? "shallow" : "full",
  };
};

/**
 * Parses unified diff text into files and hunks with both line numbers resolved,
 * which is what the split view and the comment anchors need.
 */
type DiffFileDraft = Omit<DiffFile, "displayPath" | "additions" | "deletions">;

/**
 * Reads a git blob's raw bytes at `rev:path`. Returns null if missing or not a blob.
 */
export const rawBlob = async (rev: string, path: string, dir?: string): Promise<Buffer | null> => {
  try {
    const result = await gitRaw(inDir(dir, ["cat-file", "-p", `${rev}:${path}`]));
    return result.status === 0 ? result.stdout : null;
  } catch {
    return null;
  }
};

/** Git's C-style escapes for a quoted path, besides octal byte escapes. */
const ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * A diff header's path as git wrote it, decoded: git C-quotes a path with
 * special or non-ASCII bytes (`"b/caf\303\251.ts"`, octal UTF-8 bytes) and
 * ends a `---`/`+++` path containing a space with a tab. Any `a/`/`b/`
 * prefix is kept; an unquoted path comes back as-is.
 */
export const decodeDiffPath = (raw: string): string => {
  const text = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text;
  const bytes: number[] = [];
  const body = text.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      // A whole code point: a non-BMP character (emoji) is two UTF-16 units,
      // and encoding either half alone would corrupt it.
      const char = String.fromCodePoint(body.codePointAt(i)!);
      bytes.push(...Buffer.from(char, "utf8"));
      i += char.length - 1;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
      continue;
    }
    const next = body[i + 1];
    const escaped = next === undefined ? undefined : ESCAPES[next];
    bytes.push(escaped ?? 92);
    if (escaped !== undefined) i++;
  }
  return Buffer.from(bytes).toString("utf8");
};

const parseDiffGitHeader = (line: string): { oldPath: string | null; path: string | null } => {
  const rest = line.slice("diff --git ".length);
  const m = rest.match(/^(?:"a\/(.+?)"|a\/(.+?))\s+(?:"b\/(.+?)"|b\/(.+?))$/);
  if (!m) return { oldPath: null, path: null };
  const quoted = (inner: string | undefined): string | null =>
    inner === undefined ? null : decodeDiffPath(`"${inner}"`);
  return { oldPath: quoted(m[1]) ?? m[2] ?? null, path: quoted(m[3]) ?? m[4] ?? null };
};

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;

/**
 * Both blob oids from a `--full-index` `index <old>..<new>[ <mode>]` line; the
 * all-zero oid (a side with no file) is null. An abbreviated index line (a
 * diff produced without `--full-index`) names no blob: null. Before any hunk
 * line, so a changed line's text can never be mistaken for one.
 */
const parseIndexLine = (
  line: string,
): { oldBlob: string | null; newBlob: string | null } | null => {
  const match = line.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: |$)/);
  if (!match?.[1] || !match[2] || !FULL_OID.test(match[1]) || !FULL_OID.test(match[2])) return null;
  return {
    oldBlob: ZERO_OID.test(match[1]) ? null : match[1],
    newBlob: ZERO_OID.test(match[2]) ? null : match[2],
  };
};

export const parseDiff = (text: string): DiffFile[] => {
  const files: DiffFileDraft[] = [];
  let file: DiffFileDraft | null = null;
  let hunk: DiffHunk | null = null;
  let cursor: HunkCursor = { oldLine: 0, newLine: 0 };
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const parsed = parseDiffGitHeader(line);
      file = {
        oldPath: parsed.oldPath,
        path: parsed.path,
        oldBlob: null,
        newBlob: null,
        status: "modified",
        binary: false,
        hunks: [],
        oldMode: undefined,
        newMode: undefined,
      };
      files.push(file);
      hunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }
    if (!file) continue;

    if (hunk && (oldRemaining > 0 || newRemaining > 0)) {
      const row = hunkLine(line, cursor);
      if (row) hunk.lines.push(row);
      if (line.startsWith("+")) {
        newRemaining = newRemaining - 1;
      } else if (line.startsWith("-")) {
        oldRemaining = oldRemaining - 1;
      } else if (line.startsWith(" ")) {
        oldRemaining = oldRemaining - 1;
        newRemaining = newRemaining - 1;
      }
      continue;
    }

    if (line.startsWith("index ")) {
      const blobs = parseIndexLine(line);
      if (blobs) {
        file.oldBlob = blobs.oldBlob;
        file.newBlob = blobs.newBlob;
      }
      // `index <a>..<b> <mode>`: a file whose mode did not change names it here.
      const mode = line.match(/^index [0-9a-f]+\.\.[0-9a-f]+ (\d+)$/)?.[1];
      if (mode && file.oldMode === undefined && file.newMode === undefined) {
        file.oldMode = mode;
        file.newMode = mode;
      }
      continue;
    }
    // Header lines only: inside a hunk, "--- x"/"+++ x" are a deleted "-- x" / added "++ x".
    if (hunk === null && line.startsWith("--- ")) {
      const target = decodeDiffPath(line.slice(4));
      file.oldPath = target === "/dev/null" ? null : target.replace(/^a\//, "");
      continue;
    }
    if (hunk === null && line.startsWith("+++ ")) {
      const target = decodeDiffPath(line.slice(4));
      file.path = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("old mode ")) {
      file.oldMode = line.slice("old mode ".length).trim();
      continue;
    }
    if (line.startsWith("new mode ")) {
      file.newMode = line.slice("new mode ".length).trim();
      continue;
    }
    if (line.startsWith("new file mode")) {
      file.status = "added";
      file.oldPath = null;
      file.newMode = line.slice("new file mode ".length).trim();
      file.oldMode = null;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.status = "removed";
      file.path = null;
      file.oldMode = line.slice("deleted file mode ".length).trim();
      file.newMode = null;
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = decodeDiffPath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = decodeDiffPath(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("Binary files")) {
      file.binary = true;
      const binMatch = line.match(
        /^Binary files (?:a\/(.+)|"a\/(.+)"|\/dev\/null) and (?:b\/(.+)|"b\/(.+)"|\/dev\/null) differ/,
      );
      if (binMatch) {
        const binOld = binMatch[1] ?? binMatch[2] ?? null;
        const binNew = binMatch[3] ?? binMatch[4] ?? null;
        if (binOld) file.oldPath = binOld;
        if (binNew) file.path = binNew;
        if (!binOld && binNew) file.status = "added";
        if (binOld && !binNew) file.status = "removed";
      }
      continue;
    }

    const header = parseHunkHeader(line);
    if (header) {
      cursor = hunkCursor(header);
      hunk = {
        header: header.section,
        oldStart: header.oldStart,
        newStart: header.newStart,
        lines: [],
      };
      oldRemaining = header.oldCount;
      newRemaining = header.newCount;
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const row = hunkLine(line, cursor);
    if (row) hunk.lines.push(row);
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
