// The program inside `purr-helper`, the desktop app's runtime: the official Bun
// build compiled around this file with its command-line tools trimmed away
// (`compileHelper` in scripts/build-desktop-sidecar.ts). It starts one of the
// two bundled entries the app ships next to it, `server/desktopMain.mjs` (the
// desktop shell's server) or `server/cli.mjs` (the `purr` CLI), and imports it
// from disk, so the bundle keeps its on-disk `import.meta.url` and finds the
// web UI, grammars and workers beside it as before. It refuses a file named
// anything else, so a stray invocation gets a message rather than running
// whatever it names; that is a guard against mistakes, not a boundary, as
// whoever can run purr-helper can also write a `cli.mjs`.
//
// Command line: `purr-helper <entry> [args…]`. The CLI launchers that
// install/install.sh and install/install.ps1 wrote put a plain Bun's flags
// first (`--no-env-file --config=<file> --use-system-ca`, some without the
// last), and installed launchers outlive app updates, so those flags are
// skipped. The build already does what they asked: no `.env` or `bunfig.toml`
// is read, and the system CA store is on.

import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const ENTRIES = ["desktopMain.mjs", "cli.mjs"];
const isLauncherFlag = (arg: string): boolean =>
  arg === "--no-env-file" || arg === "--use-system-ca" || arg.startsWith("--config=");

const [runtime = "purr-helper", , ...rest] = process.argv;
const start = rest.findIndex((arg) => !isLauncherFlag(arg));
const entry = start === -1 ? undefined : rest[start];
if (entry === undefined || !ENTRIES.includes(basename(entry))) {
  process.stderr.write(
    "purr-helper: runs purr's bundled server or CLI; use the purr app or the purr command\n",
  );
  process.exit(2);
}

// What the entry would see on a plain Bun: the runtime, its own path, its arguments.
process.argv = [runtime, entry, ...rest.slice(start + 1)];
await import(pathToFileURL(entry).href);
