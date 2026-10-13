/// <reference types="./deno-desktop.d.ts" />
// The desktop entrypoint. Deno-only: this is the one file in the repo allowed to
// touch the `Deno` global, and it is glue over `src/launch.ts` — no logic of its
// own beyond what a native window needs that a terminal does not.
//
// `deno desktop` picks a free port, exports DENO_SERVE_ADDRESS=tcp:127.0.0.1:<port>,
// opens a window, and navigates it to that origin once something listens there.
// Its docs speak of `Deno.serve()`; purr's `node:http` server binds the same port
// by reading the variable itself (spike: finding 1).

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter } from "node:path";

import { ghMissingMessage, knownBinDirs, parseServeAddress } from "../src/desktopEnv.ts";
import { createGitHubContext } from "../src/github.ts";
import { type LaunchedWeb, launchWeb } from "../src/launch.ts";
import { probeShell, resolveGhPath, shellCandidates } from "../src/shellPath.ts";

/** Same value as `bin/purr.ts`: a keep-alive socket must not hold the process open. */
const SHUTDOWN_GRACE_MS = 2_000;

/** Per shell. VS Code allows the same for its shell-environment resolution. */
const SHELL_PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether `gh --version` runs with `path` as PATH. Actually running it, not
 * `command -v`: that needs a POSIX shell (none on Windows) and says nothing
 * about a broken shim. The inherited PATH runs with the inherited env
 * untouched — on Windows the variable is `Path`, and spreading `process.env`
 * then adding `PATH` would hand the child both.
 */
const ghRuns = (path: string): boolean => {
  try {
    execFileSync("gh", ["--version"], {
      stdio: "ignore",
      timeout: 5_000,
      ...(path === process.env.PATH ? {} : { env: { ...process.env, PATH: path } }),
    });
    return true;
  } catch {
    return false;
  }
};

/** Windows only: whether gh exists inside the default WSL distro. Only shapes the error text. */
const wslHasGh = (): boolean => {
  try {
    execFileSync("wsl.exe", ["-e", "bash", "-ilc", "command -v gh"], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
};

const home = process.env.HOME ?? "";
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
  fallbackDirs: knownBinDirs(process.platform, home),
  delimiter,
});
if (!resolution.found) {
  alert(
    ghMissingMessage({
      platform: process.platform,
      searched: resolution.path,
      wslHasGh: process.platform === "win32" && wslHasGh(),
    }),
  );
  Deno.exit(1);
}
// Everything the server spawns (gh, git) inherits this.
if (resolution.path !== process.env.PATH) process.env.PATH = resolution.path;

/**
 * Nothing catches a throw here otherwise: a Finder launch has no stderr, so a
 * bad `DENO_SERVE_ADDRESS`, an unwritable cache dir or a failed `listen` would
 * either vanish the app or leave the webview on a connection-error page. Same
 * remedy as the missing-`gh` branch above — a native dialog, then exit 1.
 */
let launched: LaunchedWeb;
try {
  const port = parseServeAddress(process.env.DENO_SERVE_ADDRESS);
  const context = createGitHubContext();
  // The .app's cwd is `/`: no branch to infer a PR from, so land sessionless.
  // `open: false` — the window IS the browser; do not also spawn the default one.
  launched = await launchWeb({
    initial: null,
    port,
    open: false,
    shell: "desktop",
    context,
    github: context.github,
    connectivity: context.connectivity,
  });
} catch (err) {
  alert(`purr could not start its server:\n\n${err instanceof Error ? err.message : String(err)}`);
  Deno.exit(1);
}
const { server, stopBackground } = launched;

// The spike could not confirm the window's `close` event runs before the runtime
// exits, so this is the last line of defence. `unload` fires on `Deno.exit` and
// on natural completion, but NOT on an uncaught throw (verified: `deno eval` with
// an `unload` listener plus a `throw` prints the error and exits without firing
// it) — which is why the window block below is wrapped in its own try/catch
// rather than left to this hook. `stopBackground` is synchronous.
globalThis.addEventListener("unload", stopBackground);

let closing = false;
/**
 * `stopBackground` FIRST, synchronously, and again on the way out — the same
 * shape as the CLI's `installShutdownHandlers`. `server.close()` only stops
 * accepting new connections and fires `close` (where `startServer` also wires
 * `deepen.stopAll`) once the in-flight ones finish; with ANY request still open
 * (a session build parked on the clone's fetch lane, a keep-alive socket) that
 * never happens inside the grace period, and the backstop would exit with the
 * background `git fetch` still writing packs into a cache dir the next purr's
 * at-start sweep may rename — the exact leak 4a30e9b fixed for the CLI.
 */
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  stopBackground();
  const exit = (): never => {
    // Idempotent, and deliberately repeated: a request already in flight when
    // the window closed could have started a job after the first call.
    stopBackground();
    return Deno.exit(0);
  };
  Deno.unrefTimer(setTimeout(exit, SHUTDOWN_GRACE_MS));
  server.close(exit);
};

// The first `new Deno.BrowserWindow()` ADOPTS the window `deno desktop` already
// opened; it is how the `close` event becomes reachable, not a second window.
try {
  const win = new Deno.BrowserWindow({ title: "purr", width: 1440, height: 900 });
  win.addEventListener("close", shutdown);
} catch (err) {
  stopBackground();
  alert(`purr could not open its window:\n\n${err instanceof Error ? err.message : String(err)}`);
  Deno.exit(1);
}
// Activity Monitor's Quit and a terminal launch reach the process as signals.
Deno.addSignalListener("SIGTERM", shutdown);
Deno.addSignalListener("SIGINT", shutdown);
