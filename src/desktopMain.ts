// The desktop app's server entry: what the native shell (`desktop/src/main.rs`)
// runs as its sidecar, on Bun. `node:` APIs only, so the server suite covers it.
// Glue over `launchWeb`, like `bin/purr.ts`, plus
// what a windowed app needs that a terminal does not: finding `gh` without the
// login shell's PATH, and reporting to the shell instead of a terminal.
//
// The shell reads `desktopMessageLine`s off stdout: `ready` with the port the
// OS picked, `theme` for native chrome appearance, or `fatal` with the text of
// the native dialog it shows before quitting. Stdin is a pipe the shell never
// writes to; its EOF means the shell is gone (quit, crash or SIGKILL alike),
// so the server shuts down instead of living on as an orphan. Windows has no
// SIGTERM, so the EOF is also how the shell asks it to stop there.

import { execFile } from "node:child_process";
import { delimiter, parse } from "node:path";
import { promisify } from "node:util";

import {
  announceReady,
  type DesktopMessage,
  desktopMessageLine,
  knownBinDirs,
} from "./desktopEnv.ts";
import { selectHost } from "./account/hostSelection.ts";
import { HostsClosedError } from "./hostSlots.ts";
import { githubServer } from "./hostSource.ts";
import { createShutdown, launchWeb } from "./launch.ts";
import { pageSecretOf } from "./server.ts";
import { probeShell, resolveGhPath, SHELL_PROBE_TIMEOUT_MS, userShells } from "./shellPath.ts";
import { DESKTOP_INSTANCE, load as loadUiState } from "./uiState.ts";

// The shell starts us in the bundle's `server/` folder only so Bun reads the
// bundle's own bunfig.toml; that has happened by now. The desktop app has no
// current project, but the server infers one from its working directory (gh
// and git inherit it), so a bundle inside a checkout would adopt that checkout.
// The filesystem root is no project, as it was under the earlier Deno shell.
process.chdir(parse(process.cwd()).root);

const execFileAsync = promisify(execFile);

// With the shell gone, a write to its pipe is EPIPE; nobody is left to read the log.
process.stdout.on("error", () => {});

const send = (message: DesktopMessage): Promise<void> =>
  new Promise((resolve) => process.stdout.write(desktopMessageLine(message), () => resolve()));

/** Pipes are asynchronous on macOS: exit only once the shell has the line. */
const fatal = async (message: string): Promise<never> => {
  await send({ kind: "fatal", message });
  process.exit(1);
};

/**
 * Whether `gh --version` runs with `path` as PATH. Actually running it, not
 * `command -v`: that needs a POSIX shell (none on Windows) and says nothing
 * about a broken shim. The inherited PATH runs with the inherited env
 * untouched — on Windows the variable is `Path`, and spreading `process.env`
 * then adding `PATH` would hand the child both.
 */
const ghRuns = async (path: string): Promise<boolean> => {
  try {
    await execFileAsync("gh", ["--version"], {
      timeout: 5_000,
      ...(path === process.env.PATH ? {} : { env: { ...process.env, PATH: path } }),
    });
    return true;
  } catch {
    return false;
  }
};

const resolution = await resolveGhPath({
  currentPath: process.env.PATH ?? "",
  ghRuns,
  shells: userShells(),
  probe: (shell) => probeShell(shell, { timeoutMs: SHELL_PROBE_TIMEOUT_MS }),
  fallbackDirs: knownBinDirs(process.platform, process.env.HOME ?? ""),
  delimiter,
});
// Everything the server spawns (gh, git) inherits this.
if (resolution.path !== process.env.PATH) process.env.PATH = resolution.path;

/**
 * A Finder launch has no stderr, so an unwritable cache dir or a failed
 * `listen` would otherwise leave the window on its splash page: the shell's
 * native dialog, then exit 1.
 */
try {
  const hostSelection = selectHost({
    env: process.env,
  });
  if ("error" in hostSelection) {
    throw await fatal(hostSelection.error);
  }
  // The shell runs this in the bundle's own directory, never the launch
  // directory: no branch to infer a PR from, so land sessionless.
  const launched = await launchWeb({
    servers: [githubServer(hostSelection.host)],
    asked: null,
    port: 0,
    shell: "desktop",
    onThemeChange: (theme) => {
      void send({ kind: "theme", theme });
    },
  });
  // Before the launch is waited for: the shell may go while an account is still being read.
  const shutdown = createShutdown(launched.server, launched.stopBackground);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("error", shutdown);
  process.stdin.resume();

  await announceReady(
    { ...launched, page: pageSecretOf(launched.server) },
    () => loadUiState(DESKTOP_INSTANCE).global.theme,
    send,
  );
} catch (err) {
  // Closed while it loaded: the shutdown ends the process, and there is no failure to tell.
  if (!(err instanceof HostsClosedError)) {
    await fatal(
      `purr could not start its server:\n\n${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
