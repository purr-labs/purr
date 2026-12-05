// Bootstrap imported for every test file: keeps test git away from any
// enclosing repository, keeps purr's state and caches out of the user's
// real directories, prevents test suites from reaching the real `gh` binary
// on the PATH, and disables automatic git maintenance in test repositories.

import { writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, delimiter } from "node:path";
import { processTmpDir } from "./tmp.ts";
import { installCurrentClient } from "./currentClient.ts";

// 0. Git exports its repository-location and config variables to hooks, and
// `-C` does not override them: a suite run from a hook (pre-push runs
// test:perf) would point every fixture's git at the repository being
// pushed, and commit, reset and rebase there, or run the caller's hooks
// inside fixtures. Tests never mean an enclosing repository. The list is
// `git rev-parse --local-env-vars` (git 2.43) plus what hooks also get
// (`GIT_NAMESPACE`, `GIT_QUARANTINE_PATH`) and the numbered config pairs.
for (const key of [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
])
  delete process.env[key];
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key];
}

// 0b. purr's state and caches default to the user's real directories
// (~/.local/state/purr, ~/.cache/purr). A test that forgot its own override
// would read and write those: queued comments replayed (and removed) through
// a fake GitHub, preferences overwritten, test PRs left behind. Every test
// process starts with throwaway roots instead; a test that sets its own
// still wins.
const scratchHome = processTmpDir("purr-test-dirs-");
process.env.PURR_STATE_DIR = join(scratchHome, "state");
process.env.PURR_CACHE_DIR = join(scratchHome, "cache");
process.env.XDG_STATE_HOME = join(scratchHome, "xdg-state");
process.env.XDG_CACHE_HOME = join(scratchHome, "xdg-cache");
mkdirSync(process.env.PURR_STATE_DIR, { recursive: true });
mkdirSync(process.env.PURR_CACHE_DIR, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.XDG_CACHE_HOME, { recursive: true });

// 1. Disable automatic git maintenance and gc for test repositories
// Inherited config entries were dropped in step 0: these are the only ones.
const configs = [
  { key: "maintenance.auto", value: "false" },
  { key: "gc.auto", value: "0" },
];
configs.forEach(({ key, value }, i) => {
  process.env[`GIT_CONFIG_KEY_${i}`] = key;
  process.env[`GIT_CONFIG_VALUE_${i}`] = value;
});
process.env.GIT_CONFIG_COUNT = String(configs.length);

// 2. Block real gh calls with an early shim on PATH
const logName = "calls.log";
const dir = processTmpDir("purr-no-real-gh-", (scratch) => {
  // The shim creates the log on its first call, so any log at all is a leak,
  // a bare `gh` with no arguments included.
  const logFile = join(scratch, logName);
  if (!existsSync(logFile)) return;
  process.stderr.write(`purr tests: real gh calls were blocked:\n${readFileSync(logFile, "utf8")}`);
  process.exitCode = 1;
});

const logFile = join(dir, logName);
const ghScript = join(dir, "gh");
const script = `#!/bin/sh
log=${JSON.stringify(logFile)}
printf 'gh %s\\n' "$*" >> "$log"
printf 'purr tests: blocked a real gh call: %s\\n' "$*" >&2
exit 1
`;

writeFileSync(ghScript, script, { mode: 0o755 });
chmodSync(ghScript, 0o755);

process.env.PATH = dir + (process.env.PATH ? `${delimiter}${process.env.PATH}` : "");

// 3. Disallow remote git transports by default (opt-in per test for loopback HTTPS)
process.env.GIT_ALLOW_PROTOCOL = "file";

// No test may report to the real usage endpoint: an empty override means "none".
process.env.PURR_USAGE_ENDPOINT = "";

// 4. Block fetch to non-loopback hosts
const originalFetch = globalThis.fetch;
const isLoopbackHost = (hostname: string): boolean => {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname === "0.0.0.0" ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
};

globalThis.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let urlStr: string;
  if (typeof input === "string") {
    urlStr = input;
  } else if (input instanceof URL) {
    urlStr = input.href;
  } else if (typeof input === "object" && input !== null && "url" in input) {
    urlStr = input.url;
  } else {
    urlStr = String(input);
  }

  try {
    const parsed = new URL(urlStr);
    if (!isLoopbackHost(parsed.hostname)) {
      process.stderr.write(`purr tests: blocked fetch to non-loopback host: ${parsed.hostname}\n`);
      process.exitCode = 1;
      return Promise.reject(
        new Error(`purr tests: blocked fetch to non-loopback host: ${parsed.hostname}`),
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("purr tests:")) {
      return Promise.reject(err);
    }
    // If URL parsing fails, let the original fetch handle or reject it
  }

  return originalFetch.call(globalThis, input, init);
};

// 5. Block real Bun.secrets access
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const bunGlobal = (globalThis as Record<string, unknown>).Bun as
  | { secrets?: Record<string, unknown> }
  | undefined;
if (bunGlobal) {
  bunGlobal.secrets = {
    get: () => {
      throw new Error("purr tests: real Bun.secrets access is blocked");
    },
    set: () => {
      throw new Error("purr tests: real Bun.secrets access is blocked");
    },
    delete: () => {
      throw new Error("purr tests: real Bun.secrets access is blocked");
    },
  };
}

// 6. A test's requests to a purr server on this machine come from the current client: they carry
// the client protocol header, as the real web client's do (see `currentClient.ts`).
installCurrentClient();
