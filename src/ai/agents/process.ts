// The processes of the user's agents: started without a shell, in a group of their own, and ended
// with everything they started, whether purr asks them to, they end by themselves, or purr exits.
//
// Not so on Windows yet: a process there has no group. What a launcher that ended by itself had
// started is out of reach, which would take a job object, and nothing of this was tried there.
import type { ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";

import spawn from "cross-spawn";

export interface AgentProcess {
  /** What it reads and writes, as bytes. */
  input: WritableStream<Uint8Array>;
  output: ReadableStream<Uint8Array>;
  /** Resolves once it is gone, or could not be started. */
  gone: Promise<void>;
  /** Ends it, kindly at first, and resolves once it is gone. May be called again. */
  stop: () => Promise<void>;
}

/** What starts a process: a program's file, its arguments, and all it is given. */
export interface Launch {
  program: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
}

/** How long a process has to end by itself once it is told to. */
const TERMINATE_MS = 300;
/** How long the system has to end one that was killed. */
const KILL_MS = 300;

const isWindows = process.platform === "win32";

// oxlint-disable-next-line purr/no-adhoc-state -- registry: processes purr started for AI, each until it is gone
const live = new Set<ChildProcess>();

/** Sends `signal` to the process and all it started; on Windows it can only be killed. */
const signalTree = ({ pid }: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void => {
  if (pid === undefined) return;
  if (isWindows) {
    // It goes on by itself when purr is exiting.
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    })
      .on("error", () => {})
      .unref();
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // All of it has ended.
  }
};

/** purr exits without waiting for anything: what still runs is killed on the way out. */
const killAll = (): void => {
  for (const child of live) signalTree(child, "SIGKILL");
};

const start = ({ program, args, env, cwd }: Launch, stdin: "pipe" | "ignore") => {
  // `cross-spawn`, since Windows starts a `.cmd`, which is what npm installs, only through its shell.
  const child = spawn(program, [...args], {
    cwd,
    env,
    // What it writes there can hold anything of the user's, so it goes nowhere.
    stdio: [stdin, "pipe", "ignore"],
    detached: !isWindows,
    windowsHide: true,
  });
  if (live.size === 0) process.once("exit", killAll);
  live.add(child);
  const gone = new Promise<void>((resolve) => {
    const end = (): void => {
      // What it started and left behind.
      if (!isWindows) signalTree(child, "SIGKILL");
      live.delete(child);
      if (live.size === 0) process.off("exit", killAll);
      resolve();
    };
    child.once("exit", end);
    child.once("error", end);
  });
  const within = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void gone.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  const stop = async (): Promise<void> => {
    if (!live.has(child)) return;
    signalTree(child, "SIGTERM");
    if (await within(TERMINATE_MS)) return;
    signalTree(child, "SIGKILL");
    await within(KILL_MS);
  };
  return { child, gone, stop };
};

export const startAgent = (launch: Launch): AgentProcess => {
  const { child, gone, stop } = start(launch, "pipe");
  if (child.stdin === null || child.stdout === null) throw new Error("the agent has no pipes");
  // Writing to one that ended: `gone` says so.
  child.stdin.on("error", () => {});
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- node's own web streams, whose types differ from the global ones in name only
    input: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    output: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    gone,
    stop,
  };
};

/** The most a program asked for something may print. */
const MAX_PRINTED_CHARS = 1_000_000;

/** What a program printed, or null when it failed, took over `ms`, or was no longer wanted. */
export const printedBy = async (
  launch: Launch,
  ms: number,
  signal: AbortSignal,
): Promise<string | null> => {
  if (signal.aborted) return null;
  const { child, stop } = start(launch, "ignore");
  let printed = "";
  const ended = new Promise<boolean>((resolve) => {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      printed += chunk;
      if (printed.length > MAX_PRINTED_CHARS) resolve(false);
    });
    child.once("error", () => resolve(false));
    // Not `exit`: what it printed may still be on its way.
    child.once("close", (code) => resolve(code === 0));
    const over = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    if (over.aborted) resolve(false);
    over.addEventListener("abort", () => resolve(false), { once: true });
  });
  const ok = await ended;
  await stop();
  return ok ? printed : null;
};
