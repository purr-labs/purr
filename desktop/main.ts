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

import { mergePath, parseServeAddress, pathFromShellOutput } from "../src/desktopEnv.ts";
import { type LaunchedWeb, launchWeb } from "../src/launch.ts";

/** Same value as `bin/purr.ts`: a keep-alive socket must not hold the process open. */
const SHUTDOWN_GRACE_MS = 2_000;

/** Same shape as `src/viewers.ts#has`; runs only at startup. */
const onPath = (name: string): boolean => {
  try {
    execFileSync("command", ["-v", name], { shell: "/bin/sh", stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/**
 * The PATH a login shell sees — where Homebrew, nix, asdf and friends put
 * themselves. Finder launches apps with `/usr/bin:/bin:/usr/sbin:/sbin`, which
 * has no `gh`. Login (`-l`), NOT interactive (`-i`): `.zshrc` may print, prompt,
 * or start tmux. Empty on failure or timeout.
 *
 * `exec /usr/bin/printenv PATH`, not `printf %s "$PATH"`, because `$SHELL` is
 * whatever the user chose: fish expands `"$PATH"` as a SPACE-joined list, so the
 * shell-interpolated form hands `mergePath` one bogus entry and a fish user
 * silently gets no `gh`. `printenv` is an external binary, and every shell
 * exports PATH to its children colon-joined. `pathFromShellOutput` then makes it
 * banner-proof: a `.zprofile` that prints keeps its output on earlier lines.
 */
const loginShellPath = (): string => {
  try {
    return pathFromShellOutput(
      execFileSync(process.env.SHELL ?? "/bin/zsh", ["-lc", "exec /usr/bin/printenv PATH"], {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return "";
  }
};

if (!onPath("gh")) {
  process.env.PATH = mergePath(loginShellPath(), process.env.PATH ?? "");
}
if (!onPath("gh")) {
  alert(
    "purr needs the GitHub CLI (gh) on your PATH.\n\n" +
      "Install it with `brew install gh`, run `gh auth login`, then open purr again.",
  );
  Deno.exit(1);
}

/**
 * Nothing catches a throw here otherwise: a Finder launch has no stderr, so a
 * bad `DENO_SERVE_ADDRESS`, an unwritable cache dir or a failed `listen` would
 * either vanish the app or leave the webview on a connection-error page. Same
 * remedy as the missing-`gh` branch above — a native dialog, then exit 1.
 */
let launched: LaunchedWeb;
try {
  const port = parseServeAddress(process.env.DENO_SERVE_ADDRESS);
  // The .app's cwd is `/`: no branch to infer a PR from, so land sessionless.
  // `open: false` — the window IS the browser; do not also spawn the default one.
  launched = await launchWeb({ initial: null, port, open: false, shell: "desktop" });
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
