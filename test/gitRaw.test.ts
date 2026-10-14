// The async git runner's cancellation: a stopped run settles only once its
// child has exited. And a run never loses its output silently.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { gitRaw, setGitLauncherForTests } from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("an aborted git run rejects only after its git has exited", async (t) => {
  const bin = tmpDir(t, "purr-slowgit-");
  const exited = join(bin, "exited");
  const started = join(bin, "started");
  // A git that takes its time to stop: it notes SIGTERM, then lingers a moment.
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `trap 'kill $! 2>/dev/null; sleep 0.3; : > ${JSON.stringify(exited)}; exit 143' TERM`,
      `: > ${JSON.stringify(started)}`,
      "sleep 10 &",
      "wait $!",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "git"), 0o755);
  const controller = new AbortController();
  const running = gitRaw(["status"], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
    signal: controller.signal,
  });
  while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 10));
  const reason = new Error("cancelled");
  controller.abort(reason);
  await assert.rejects(running, (error) => error === reason);
  assert.ok(existsSync(exited), "the run settled while its git was still running");
});

void test("a git launched without output pipes fails the run instead of losing its output", async (t) => {
  let killed = false;
  t.after(
    setGitLauncherForTests((base) => ({
      ...base,
      spawn: (args, options) => {
        const child = base.spawn(args, { ...options, stdio: ["pipe", "ignore", "ignore"] });
        const kill = child.kill.bind(child);
        child.kill = (signal) => {
          killed = true;
          return kill(signal);
        };
        return child;
      },
    })),
  );
  await assert.rejects(gitRaw(["--version"]), /launched without stdout and stderr pipes/);
  assert.ok(killed, "the pipeless child is stopped");
});
