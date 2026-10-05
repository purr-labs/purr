// A `git` wrapper first on PATH that holds ONE matching call's answer: the
// real git runs at once and its output is captured, then delivery waits until
// the test releases it. How a test makes a read that started before some
// change (a clone's history completing) land after it, with the old answer —
// the interleaving an async cache must not publish. Every other call passes
// straight through, so reads after the held one are never held by accident.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

export interface GitBarrier {
  /** Resolves once the held call's git has run and its answer is captured. */
  captured: () => Promise<void>;
  /** Lets the held call deliver its captured answer. */
  release: () => void;
}

/**
 * Holds the `skip + 1`-th call whose arguments match `caseGlob` (a shell
 * `case` pattern over `"$*"`), for the test's duration.
 */
export const installGitBarrier = (t: TestContext, caseGlob: string, skip = 0): GitBarrier => {
  const bin = tmpDir(t, "purr-fakegit-barrier-");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const seen = join(bin, "seen");
  const claim = join(bin, "claim");
  const out = join(bin, "out");
  const capturedFile = join(bin, "captured");
  const releaseFile = join(bin, "release");
  mkdirSync(seen);
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'case "$*" in',
      `  ${caseGlob})`,
      // Counted with mkdir, which is atomic: concurrent calls never share a slot.
      "    n=0",
      `    while ! mkdir ${JSON.stringify(seen)}/$n 2>/dev/null; do n=$((n+1)); done`,
      `    if [ "$n" -eq ${skip} ] && mkdir ${JSON.stringify(claim)} 2>/dev/null; then`,
      `      "${realGit}" "$@" > ${JSON.stringify(out)}`,
      "      status=$?",
      `      : > ${JSON.stringify(capturedFile)}`,
      `      while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.01; done`,
      `      cat ${JSON.stringify(out)}`,
      "      exit $status",
      "    fi",
      "    ;;",
      "esac",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  const release = (): void => writeFileSync(releaseFile, "");
  t.after(() => {
    process.env.PATH = prev;
    // A held call never outlives its test; the directory may already be gone.
    if (existsSync(bin)) release();
  });
  return {
    captured: async () => {
      for (let i = 0; i < 3000 && !existsSync(capturedFile); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!existsSync(capturedFile)) throw new Error(`no git call matched ${caseGlob}`);
    },
    release,
  };
};
