// An args-recording fake `gh` for node:test: records every invocation's argv
// and answers from a queue of canned stdout payloads.

import type { TestContext } from "node:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export interface RecordedCall {
  args: string[];
  /** The stdin body, captured only for `--input` calls (JSON GraphQL bodies). */
  stdin?: string;
}

export interface FakeGh {
  /** Every gh invocation so far, as raw argv arrays. */
  calls: () => string[][];
  /** Every gh invocation with its captured stdin (for `--input -` calls). */
  recorded: () => RecordedCall[];
  /** Queues stdout payloads, consumed one per gh call. `"!error"` fails the call. */
  respond: (...payloads: string[]) => void;
}

/**
 * Installs a fake `gh` first on PATH that records each call's argv and
 * answers from a queue of canned responses; uninstalled after the test.
 */
export const installFakeGh = (t: TestContext): FakeGh => {
  const dir = mkdtempSync(join(tmpdir(), "purr-fake-gh-"));
  const log = join(dir, "calls.json");
  const responses = join(dir, "responses.json");
  writeFileSync(log, "[]");
  writeFileSync(responses, "[]");
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const calls = JSON.parse(fs.readFileSync(${JSON.stringify(log)}, "utf8"));
const args = process.argv.slice(2);
// Only --input calls have a body on stdin; reading otherwise would block
// forever on the parent's never-closed pipe.
const stdin = args.includes("--input") ? fs.readFileSync(0, "utf8") : undefined;
calls.push(stdin === undefined ? { args } : { args, stdin });
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls));
const queue = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, "utf8"));
const next = queue.shift();
fs.writeFileSync(${JSON.stringify(responses)}, JSON.stringify(queue));
if (next === "!error") { process.stderr.write("gh: kaboom"); process.exit(1); }
process.stdout.write(next ?? "{}");
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
  const recorded = (): RecordedCall[] => JSON.parse(readFileSync(log, "utf8")) as RecordedCall[];
  return {
    recorded,
    calls: () => recorded().map((call) => call.args),
    respond: (...payloads) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
      const queue = JSON.parse(readFileSync(responses, "utf8")) as string[];
      writeFileSync(responses, JSON.stringify([...queue, ...payloads]));
    },
  };
};
