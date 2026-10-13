// Bootstrap imported for every test file: prevents test suites from reaching
// the real `gh` binary on the PATH and disables automatic git maintenance
// in test repositories.

import { writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { join, delimiter } from "node:path";
import { processTmpDir } from "./tmp.ts";

// 1. Disable automatic git maintenance and gc for test repositories
const existingCount = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
const configs = [
  { key: "maintenance.auto", value: "false" },
  { key: "gc.auto", value: "0" },
];
configs.forEach(({ key, value }, i) => {
  const idx = existingCount + i;
  process.env[`GIT_CONFIG_KEY_${idx}`] = key;
  process.env[`GIT_CONFIG_VALUE_${idx}`] = value;
});
process.env.GIT_CONFIG_COUNT = String(existingCount + configs.length);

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
