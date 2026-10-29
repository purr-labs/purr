// The desktop app's server entry: what the native shell (`desktop/src/main.rs`)
// runs as its sidecar, on Bun. `node:` APIs only, so the server suite covers it.
// Glue over `launchWeb`, like `bin/purr.ts`, plus
// what a windowed app needs that a terminal does not: finding `gh` without the
// login shell's PATH, and reporting to the shell instead of a terminal.
//
// The shell reads `desktopMessageLine`s off stdout: `ready` with the port the
// OS picked (then `gh`, where gh is, for its updater), or `fatal` with the text of the native dialog it shows before
// quitting. Stdin is a pipe the shell never writes to; its EOF means the shell
// is gone (quit, crash or SIGKILL alike), so the server shuts down instead of
// living on as an orphan. Windows has no SIGTERM, so the EOF is also how the
// shell asks it to stop there.

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, parse } from "node:path";
import { promisify } from "node:util";

import {
  type DesktopMessage,
  desktopMessageLine,
  ghMissingMessage,
  ghReport,
  knownBinDirs,
} from "./desktopEnv.ts";
import { createGitHubContext } from "./github.ts";
import { selectHost } from "./account/hostSelection.ts";
import { createShutdown, type LaunchedWeb, launchWeb } from "./launch.ts";
import { probeShell, resolveGhPath, shellCandidates } from "./shellPath.ts";

// The shell starts us in the bundle's `server/` folder only so Bun reads the
// bundle's own bunfig.toml; that has happened by now. The desktop app has no
// current project, but the server infers one from its working directory (gh
// and git inherit it), so a bundle inside a checkout would adopt that checkout.
// The filesystem root is no project, as it was under the earlier Deno shell.
process.chdir(parse(process.cwd()).root);

/** Per shell. VS Code allows the same for its shell-environment resolution. */
const SHELL_PROBE_TIMEOUT_MS = 10_000;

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

/** Windows only: whether gh exists inside the default WSL distro. Only shapes the error text. */
const wslHasGh = async (): Promise<boolean> => {
  try {
    await execFileAsync("wsl.exe", ["-e", "bash", "-ilc", "command -v gh"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
};

const resolution = await resolveGhPath({
  currentPath: process.env.PATH ?? "",
  ghRuns,
  shells: shellCandidates({
    platform: process.platform,
    // `userInfo()` throws for a uid with no user-database entry.
    userShell: (() => {
      try {
        return userInfo().shell;
      } catch {
        return undefined;
      }
    })(),
    envShell: process.env.SHELL,
    exists: existsSync,
  }),
  probe: (shell) => probeShell(shell, { timeoutMs: SHELL_PROBE_TIMEOUT_MS }),
  fallbackDirs: knownBinDirs(process.platform, process.env.HOME ?? ""),
  delimiter,
});
if (!resolution.found) {
  await fatal(
    ghMissingMessage({
      platform: process.platform,
      searched: resolution.path,
      wslHasGh: process.platform === "win32" && (await wslHasGh()),
    }),
  );
}
// Everything the server spawns (gh, git) inherits this.
if (resolution.path !== process.env.PATH) process.env.PATH = resolution.path;

/**
 * A Finder launch has no stderr, so an unwritable cache dir or a failed
 * `listen` would otherwise leave the window on its splash page. Same remedy as
 * the missing-`gh` branch above: the shell's native dialog, then exit 1.
 */
let launched: LaunchedWeb;
try {
  const hostSelection = selectHost({
    env: process.env,
  });
  if ("error" in hostSelection) {
    throw await fatal(hostSelection.error);
  }
  const context = createGitHubContext({ host: hostSelection.host });
  await context.account.ready;
  // The shell runs this in the bundle's own directory, never the launch
  // directory: no branch to infer a PR from, so land sessionless.
  // `open: false`: the window IS the browser; do not also spawn the default one.
  launched = await launchWeb({
    initial: null,
    port: 0,
    open: false,
    shell: "desktop",
    github: context.github,
    connectivity: context.connectivity,
    account: context.account,
  });
} catch (err) {
  await fatal(
    `purr could not start its server:\n\n${err instanceof Error ? err.message : String(err)}`,
  );
  throw err; // unreachable: `fatal` exits
}
const { server, stopBackground } = launched;

const shutdown = createShutdown(server, stopBackground);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, shutdown);
process.stdin.on("end", shutdown);
process.stdin.on("error", shutdown);
process.stdin.resume();

const address = server.address();
// Always an AddressInfo for a TCP listener; a string only for a pipe or socket path.
if (address === null || typeof address === "string") {
  await fatal(`purr could not start its server:\n\nunexpected address ${String(address)}`);
} else {
  await send({ kind: "ready", port: address.port });
  // For the shell's updater, which runs `gh auth token` itself (see
  // `desktop/src/update.rs`): the one place `gh` is looked for is above.
  const gh = ghReport({
    path: process.env.PATH ?? "",
    platform: process.platform,
    isExecutable: (file) => {
      try {
        if (!statSync(file).isFile()) return false;
        if (process.platform !== "win32") accessSync(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
  });
  if (gh) await send(gh);
}
