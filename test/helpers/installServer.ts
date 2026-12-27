// The parent side of `installServerChild.ts`, and the fixture repository both the
// fixture recorder and the upgrade journey build from `test/fixtures/installs/repo.fi`.
//
// A recorded install holds absolute paths (the clone a session was built in, the
// repo path of a review state file). The recorder replaces the run's temp root with
// `ROOT_TOKEN` before saving; a test copies the tree into its own root and puts the
// new path back (`copyInstall`), so the cached clone path is relocated explicitly.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { Viewer } from "../../src/account/account.ts";
import { getBuilderEnv } from "./fixtureGit.ts";
import type { ChildCommand, ChildConfig, ChildRequest } from "./installServerChild.ts";

/** Stands for the install's temp root in a recorded file. */
export const ROOT_TOKEN = "@@INSTALL_ROOT@@";

export const INSTALLS_DIR = join(import.meta.dirname, "..", "fixtures", "installs");
export const FAST_IMPORT_STREAM = join(INSTALLS_DIR, "repo.fi");
export const CHILD_ENTRY = join(import.meta.dirname, "installServerChild.ts");

/**
 * An environment holding none of the parent's git location or config variables (hooks
 * export them) and none of its purr variables (a test sets the ones it means).
 */
export const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") || key.startsWith("PURR_")) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
};

/** No system or global git config, and no automatic maintenance, for the server's git. */
const GIT_CONFIG: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

/** git on the fixture repositories, in the suite's allowlisted builder environment. */
export const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: getBuilderEnv() }).trim();

const fastImport = (dir: string): void => {
  execFileSync("git", ["-C", dir, "fast-import", "--quiet"], {
    input: readFileSync(FAST_IMPORT_STREAM),
    env: getBuilderEnv(),
  });
};

/** A bare origin at `origin` and a checkout of it at `clone`, both from the stream. */
const originAndClone = (origin: string, clone: string): void => {
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  fastImport(origin);
  mkdirSync(clone, { recursive: true });
  git(clone, "init", "-q", "-b", "main");
  fastImport(clone);
  git(clone, "remote", "add", "origin", origin);
  git(clone, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
  git(clone, "checkout", "-q", "main");
};

export interface InstallRepo {
  /** The bare "GitHub" remote, at a path shaped like `github.com/octo/smoke.git`. */
  origin: string;
  /** The user's checkout purr ran in: every commit, origin as its remote, no FETCH_HEAD. */
  clone: string;
  /**
   * The F1 CLI instance's checkout of `faux-org/widgets` on the Enterprise host, whose
   * PR 7 is PR 1's commits.
   */
  gheClone: string;
  /** `gheClone`'s bare origin. */
  gheOrigin: string;
  base: string;
  /** PR 1's commits, oldest first; the last is its head. */
  pr1: string[];
  pr2: string;
  /** PR 3's head: the PR the F1 install merged. */
  pr3: string;
}

/**
 * The fixture repositories under `root`, from the committed fast-import stream: the
 * same commit ids every time, so they match what a recorded session cache names.
 */
export const buildInstallRepo = (root: string): InstallRepo => {
  const origin = join(root, "github.com", "octo", "smoke.git");
  const clone = join(root, "clone");
  originAndClone(origin, clone);
  const gheOrigin = join(root, "ghe.faux-org.example", "faux-org", "widgets.git");
  const gheClone = join(root, "work");
  originAndClone(gheOrigin, gheClone);
  git(gheOrigin, "update-ref", "refs/pull/7/head", "refs/pull/1/head");
  git(gheOrigin, "update-ref", "-d", "refs/pull/1/head");
  const pr1Head = git(origin, "rev-parse", "refs/pull/1/head");
  return {
    origin,
    clone,
    gheClone,
    gheOrigin,
    base: git(origin, "rev-parse", "refs/heads/main"),
    pr1: [git(origin, "rev-parse", `${pr1Head}~1`), pr1Head],
    pr2: git(origin, "rev-parse", "refs/pull/2/head"),
    pr3: git(origin, "rev-parse", "refs/pull/3/head"),
  };
};

const textFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...textFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".json")) out.push(path);
  }
  return out;
};

/** Replaces every `from` with `to` in the JSON files under `dir`. */
export const rewritePaths = (dir: string, from: readonly string[], to: string): void => {
  for (const file of textFiles(dir)) {
    const text = readFileSync(file, "utf8");
    let next = text;
    for (const f of from) next = next.split(f).join(to);
    if (next !== text) writeFileSync(file, next);
  }
};

const ISO = /"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z)"/g;

/**
 * Moves every timestamp in `file` (each JSON string that is exactly one) by `deltaMs`,
 * so a clock recorded relative to the recording reads the same relative to now.
 */
const shiftClocks = (file: string, deltaMs: number): void => {
  const text = readFileSync(file, "utf8");
  const next = text.replace(ISO, (_, iso: string) => {
    const shifted = new Date(Date.parse(iso) + deltaMs).toISOString();
    return JSON.stringify(iso.includes(".") ? shifted : shifted.replace(/\.\d{3}Z$/, "Z"));
  });
  if (next !== text) writeFileSync(file, next);
};

/**
 * The recorded clocks a server ages, rebased to now, so every run sees the install
 * as it was right after the recording: a merge operation expires 24 h after it
 * started, and reach goes stale after 48 h (teams after 7 days). The other
 * recorded times age nothing the journey reads: a tab snapshot's `asOf` only orders
 * two snapshots, ui-state's `touched` clocks evict by count, the session cache's
 * `cachedAt` and a state file's `lastInteractionAt` feed only the storage janitor
 * (off: PURR_GC=0), and credential stamps are compared for equality, not age.
 */
const rebaseClocks = (state: string, recordedAt: string): void => {
  const delta = Date.now() - Date.parse(recordedAt);
  for (const file of textFiles(state)) {
    const rel = file.slice(state.length + 1);
    if (rel.startsWith("merge-ops/") || rel.endsWith("identity-reach.json")) {
      shiftClocks(file, delta);
    }
  }
};

/**
 * Fixture `name`'s state and cache trees, copied to `<root>/state` and `<root>/cache`
 * with the recorded root replaced by `root`'s real path (a server keys a CLI instance
 * by its resolved cwd, so a symlinked temp dir must not reach the files lexically),
 * and its aging clocks rebased to now (`rebaseClocks`). Returns that real root and
 * the two directories.
 */
export const copyInstall = (
  name: string,
  root: string,
): { root: string; state: string; cache: string } => {
  const real = realpathSync(root);
  const state = join(real, "state");
  const cache = join(real, "cache");
  cpSync(join(INSTALLS_DIR, name, "state"), state, { recursive: true });
  cpSync(join(INSTALLS_DIR, name, "cache"), cache, { recursive: true });
  for (const dir of [state, cache]) rewritePaths(dir, [ROOT_TOKEN], real);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the recorder
  const recorded = readJson(join(INSTALLS_DIR, name, "recorded.json")) as { recordedAt: string };
  rebaseClocks(state, recorded.recordedAt);
  return { root: real, state, cache };
};

export const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

export const realRoot = (root: string): string[] => {
  const real = realpathSync(root);
  return real === root ? [root] : [root, real];
};

export interface InstallServer {
  base: string;
  proc: ChildProcess;
  command: (command: ChildCommand) => Promise<unknown>;
  requests: () => Promise<ChildRequest[]>;
  /** Closes the server and waits for its process to end. */
  stop: () => Promise<void>;
  /** stderr so far, for a failure message. */
  stderr: () => string;
  /** Every git process that reached for a remote, by any server under the same `home`. */
  gitNetwork: () => string[];
}

/** A git subcommand that goes to a remote, as one argv element. */
const TRANSPORT = /^(fetch|fetch-pack|clone|pull|ls-remote|remote-[a-z]+)$/;

/** One argv's way to a remote: a transport subcommand, or the upload-pack it starts. */
const reachesRemote = (argv: string[]): boolean =>
  argv.some((arg) => TRANSPORT.test(arg) || arg.includes("upload-pack"));

/**
 * Every git process (and child git spawned) that reached for a remote, from git's own
 * trace2 log: a fetch shows however it was dispatched (`remote update` runs `fetch` as
 * a child that no PATH wrapper sees), and a local transport starts `git-upload-pack`.
 */
const transportsIn = (trace: string): string[] => {
  if (!existsSync(trace)) return [];
  const out: string[] = [];
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    if (line === "") continue;
    let event: { event?: string; argv?: unknown };
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one trace2 event
      event = JSON.parse(line) as { event?: string; argv?: unknown };
    } catch {
      continue; // a line another process is still appending
    }
    if (event.event !== "start" && event.event !== "child_start") continue;
    if (!Array.isArray(event.argv)) continue;
    const argv = event.argv.map(String);
    if (reachesRemote(argv)) out.push(argv.join(" "));
  }
  return out;
};

/** The git trace2 log every server under `home` appends to. */
const traceOf = (home: string): string => join(home, "git-trace2.jsonl");

/**
 * Every git process under `home` that reached for a remote so far, by any server; a
 * test takes its length before starting one, to check a phase from the very start.
 */
export const gitTransports = (home: string): string[] => transportsIn(traceOf(home));

export interface StartInstallServer {
  /** The checkout whose `installServerChild.ts` runs (default this one). */
  entry?: string;
  cwd?: string;
  state: string;
  cache: string;
  /** XDG roots and HOME for the child, so nothing reaches the user's own. */
  home: string;
  /** The CLI instance's key (PURR_INSTANCE_KEY); unused by a desktop instance. */
  instanceKey?: string;
  config: ChildConfig;
  /** A command that runs the server's in turn (`strace …`); `proc` is then that command's. */
  through?: readonly string[];
  timeoutMs?: number;
}

/** A purr server process over `state` and `cache`, listening once this resolves. */
export const startInstallServer = (opts: StartInstallServer): Promise<InstallServer> =>
  new Promise((resolve, reject) => {
    const trace = traceOf(opts.home);
    const env = cleanEnv({
      PURR_STATE_DIR: opts.state,
      PURR_CACHE_DIR: opts.cache,
      XDG_STATE_HOME: join(opts.home, "xdg-state"),
      XDG_CACHE_HOME: join(opts.home, "xdg-cache"),
      XDG_CONFIG_HOME: join(opts.home, "xdg-config"),
      HOME: opts.home,
      PURR_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      PURR_GC: "0",
      PURR_CHILD_CONFIG: JSON.stringify(opts.config),
      ...(opts.instanceKey === undefined ? {} : { PURR_INSTANCE_KEY: opts.instanceKey }),
      // A CLI purr on an Enterprise host runs with GH_HOST naming it.
      ...(opts.config.host === "github.com" ? {} : { GH_HOST: opts.config.host }),
      ...GIT_CONFIG,
      GIT_TRACE2_EVENT: trace,
    });
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_REPO", "NO_COLOR"]) delete env[key];
    if (opts.config.host === "github.com") delete env.GH_HOST;
    const argv = [...(opts.through ?? []), process.execPath, opts.entry ?? CHILD_ENTRY];
    const proc = spawn(argv[0]!, argv.slice(1), {
      env,
      cwd: opts.cwd ?? opts.home,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let nextId = 1;
    const waiting = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    let listening = false;
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`install server did not listen in time:\n${stderr}`));
    }, opts.timeoutMs ?? 60_000);
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      let newline = stdout.indexOf("\n");
      while (newline >= 0) {
        const line = stdout.slice(0, newline);
        stdout = stdout.slice(newline + 1);
        newline = stdout.indexOf("\n");
        const port = /^PORT=(\d+)$/.exec(line);
        if (port && !listening) {
          listening = true;
          clearTimeout(timer);
          resolve(server(`http://127.0.0.1:${port[1]}`));
          continue;
        }
        const reply = /^(ACK|ERR) (\d+) (.*)$/.exec(line);
        if (reply) {
          const entry = waiting.get(Number(reply[2]));
          waiting.delete(Number(reply[2]));
          const value: unknown = JSON.parse(reply[3]!);
          if (reply[1] === "ACK") entry?.resolve(value);
          else entry?.reject(new Error(String(value)));
        }
      }
    });
    const exited = new Promise<void>((done) => proc.on("exit", () => done()));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      for (const entry of waiting.values()) entry.reject(new Error(`server exited (${code})`));
      waiting.clear();
      if (!listening)
        reject(new Error(`install server exited (${code}) before listening:\n${stderr}`));
    });
    const command = (cmd: ChildCommand): Promise<unknown> =>
      new Promise((done, fail) => {
        const id = nextId++;
        waiting.set(id, { resolve: done, reject: fail });
        proc.stdin?.write(`${JSON.stringify({ id, ...cmd })}\n`);
      });
    const server = (base: string): InstallServer => ({
      base,
      proc,
      command,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the child's `requests` answer
      requests: async () => (await command({ op: "requests" })) as ChildRequest[],
      stop: async () => {
        if (proc.exitCode !== null) return;
        await command({ op: "exit" }).catch(() => undefined);
        await exited;
      },
      stderr: () => stderr,
      gitNetwork: () => transportsIn(trace),
    });
  });

/** The viewer table and gh table for a set of gh-held identities. */
export const ghWorld = (
  host: string,
  users: readonly Viewer[],
  active: string | null,
  extraViewers: readonly { token: string; viewer: Viewer }[] = [],
): ChildConfig => ({
  host,
  gh: {
    accounts: Object.fromEntries(users.map((u) => [u.login, `token_${u.login}`])),
    active,
  },
  viewers: Object.fromEntries([
    ...users.map((u) => [`token_${u.login}`, u] as const),
    ...extraViewers.map((e) => [e.token, e.viewer] as const),
  ]),
});
