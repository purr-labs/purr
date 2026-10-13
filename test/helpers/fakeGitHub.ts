import type { TestContext } from "node:test";
import {
  createFakeGhEngine,
  type FakeGh,
  type FakeGhEngine,
  type FakeGhOptions,
} from "./fakeGhEngine.ts";
import { createGitHub, type GitHub } from "../../src/github.ts";
import { createConnectivity, type Connectivity } from "../../src/connectivity.ts";
import type { GhTransport } from "../../src/ghTransport.ts";

export interface FakeGitHubOptions extends FakeGhOptions {
  missingBinary?: boolean;
  connectivity?: Connectivity;
}

export interface FakeGitHub extends FakeGh {
  github: GitHub;
  client: GitHub;
  connectivity: Connectivity;
  transport: GhTransport;
  engine: FakeGhEngine;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024; // 1 MiB

export const createEnoentError = (binary = "gh", args: string[] = []): Error => {
  const cmd = [binary, ...args].join(" ");
  const err = new Error(`spawn ${binary} ENOENT`);
  Object.assign(err, {
    code: "ENOENT",
    errno: -2,
    syscall: `spawn ${binary}`,
    path: binary,
    spawnfile: binary,
    file: binary,
    cmd,
    command: cmd,
    stdout: "",
    stderr: "",
  });
  return err;
};

export const createExitError = (
  status: number,
  stdoutStr: string,
  stderrStr: string,
  args: string[] = [],
): Error => {
  const cmd = `gh ${args.join(" ")}`;
  const message = `Command failed: ${cmd}\n${stderrStr}`;
  const err = new Error(message);
  Object.assign(err, {
    code: status,
    cmd,
    command: cmd,
    stdout: stdoutStr,
    stderr: stderrStr,
  });
  return err;
};

export const createMaxBufferError = (
  stream: "stdout" | "stderr",
  args: string[] = [],
  stdout = "",
  stderr = "",
): RangeError => {
  const cmd = `gh ${args.join(" ")}`;
  const err = new RangeError(`${stream} maxBuffer length exceeded`);
  Object.assign(err, {
    code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    cmd,
    command: cmd,
    stdout,
    stderr,
  });
  return err;
};

export const createInProcessGhTransport = (
  engine: FakeGhEngine,
  options: FakeGitHubOptions = {},
): GhTransport => {
  return async (args, transportOptions) => {
    // Yield to the event loop so concurrent I/O (e.g. concurrent HTTP requests) can interleave
    await new Promise((resolve) => setImmediate(resolve));
    if (options.missingBinary) {
      throw createEnoentError("gh", args);
    }
    const maxBuffer = transportOptions?.maxBuffer ?? DEFAULT_MAX_BUFFER;
    const rawStdin = transportOptions?.input;
    const result = await engine.execute(args, rawStdin);

    const stdoutStr = result.stdout.toString("utf8");
    const stderrStr = result.stderr.toString("utf8");

    if (result.stdout.length > maxBuffer) {
      throw createMaxBufferError("stdout", args, stdoutStr.slice(0, maxBuffer), stderrStr);
    }
    if (result.stderr.length > maxBuffer) {
      throw createMaxBufferError("stderr", args, stdoutStr, stderrStr.slice(0, maxBuffer));
    }

    if (result.status === 0) {
      return { stdout: stdoutStr, stderr: stderrStr };
    }

    throw createExitError(result.status, stdoutStr, stderrStr, args);
  };
};

/**
 * Builds an in-process fake GitHub client with an engine, transport, and connectivity.
 * No child process, no unix socket, no PATH, no disk.
 */
export const fakeGitHub = (t?: TestContext, options: FakeGitHubOptions = {}): FakeGitHub => {
  const engine = createFakeGhEngine(options);
  const transport = createInProcessGhTransport(engine, options);
  const connectivity = options.connectivity ?? createConnectivity();
  const github = createGitHub({ transport, connectivity });

  t?.after(() => {
    engine.dispose();
  });

  return {
    github,
    client: github,
    connectivity,
    transport,
    engine,
    respond: engine.respond,
    respondWhen: engine.respondWhen,
    respondAlways: engine.respondAlways,
    respondWhenGated: engine.respondWhenGated,
    idle: engine.idle,
    reset: engine.reset,
    calls: engine.calls,
    recorded: engine.recorded,
  };
};
